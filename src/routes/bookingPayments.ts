import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { pool } from '../db.js';
import { rateAllowed } from '../rateLimit.js';

const router = Router();
router.use(requireAuth);

const MIN_PAISE = 100;
const MAX_PAISE = 100000000;

function razorpayKeys() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  return keyId && keySecret ? { keyId, keySecret } : null;
}

const orderSchema = z.object({
  serviceName: z.string().min(1).max(100),
  itemName: z.string().min(1).max(300),
  amount: z.coerce.number().finite(), // rupees. TODO: compute on the server from the catalog table
  tripDate: z.string().date().optional(),
});
const verifySchema = z.object({
  bookingId: z.string().uuid(),
  razorpayOrderId: z.string().min(1).max(100),
  razorpayPaymentId: z.string().min(1).max(100),
  razorpaySignature: z.string().min(1).max(200),
});

// Creates a pending booking and a Razorpay order for it.
router.post('/order', async (request, response, next) => {
  const keys = razorpayKeys();
  if (!keys) return response.status(503).json({ error: 'Payments are not available right now.' });
  if (!rateAllowed('bookpay:' + request.user!.id, 20, 15 * 60 * 1000)) {
    return response.status(429).json({ error: 'Too many payment attempts. Try again later.' });
  }
  const parsed = orderSchema.safeParse(request.body);
  const amountPaise = parsed.success ? Math.round(parsed.data.amount * 100) : 0;
  if (!parsed.success || amountPaise < MIN_PAISE || amountPaise > MAX_PAISE) {
    return response.status(400).json({ error: 'Invalid booking details or amount.' });
  }
  const input = parsed.data;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const priceText = 'Rs ' + (amountPaise / 100).toLocaleString('en-IN');
    const booking = await client.query<{ id: string }>(
      "INSERT INTO bookings (user_id, service_name, item_name, price, trip_date, payment_status, status) VALUES ($1, $2, $3, $4, $5, 'pending', 'upcoming') RETURNING id",
      [request.user!.id, input.serviceName, input.itemName, priceText, input.tripDate ?? null],
    );
    const bookingId = booking.rows[0].id;

    const orderResponse = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic ' + Buffer.from(keys.keyId + ':' + keys.keySecret).toString('base64'),
      },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: 'LT-BK-' + bookingId.slice(0, 8), notes: { bookingId, userId: request.user!.id } }),
    });
    const order = (await orderResponse.json().catch(() => null)) as { id?: string; amount?: number; currency?: string } | null;
    if (!orderResponse.ok || !order?.id) {
      await client.query('ROLLBACK');
      return response.status(502).json({ error: 'The payment provider could not create the order. Please try again.' });
    }

    await client.query(
      'INSERT INTO payments (booking_id, user_id, razorpay_order_id, amount_paise) VALUES ($1, $2, $3, $4)',
      [bookingId, request.user!.id, order.id, amountPaise],
    );
    await client.query('COMMIT');
    return response.status(201).json({ bookingId, orderId: order.id, amount: order.amount ?? amountPaise, currency: order.currency ?? 'INR', keyId: keys.keyId });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return next(error);
  } finally {
    client.release();
  }
});

// Verifies the signature, then marks payment SUCCESS and booking paid (safe to retry).
router.post('/verify', async (request, response, next) => {
  const keys = razorpayKeys();
  if (!keys) return response.status(503).json({ error: 'Payments are not available right now.' });
  const parsed = verifySchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: 'Payment verification details are required.' });
  const { bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = parsed.data;

  const expected = createHmac('sha256', keys.keySecret).update(razorpayOrderId + '|' + razorpayPaymentId).digest('hex');
  const matches = expected.length === razorpaySignature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(razorpaySignature));
  if (!matches) return response.status(400).json({ error: 'Invalid payment signature.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM payments WHERE user_id = $1 AND booking_id = $2 AND razorpay_order_id = $3 FOR UPDATE',
      [request.user!.id, bookingId, razorpayOrderId],
    );
    const payment = found.rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return response.status(404).json({ error: 'Payment order not found.' });
    }
    if (payment.status === 'PENDING') {
      await client.query(
        "UPDATE payments SET razorpay_payment_id = $1, razorpay_signature = $2, status = 'SUCCESS', updated_at = NOW() WHERE id = $3",
        [razorpayPaymentId, razorpaySignature, payment.id],
      );
      await client.query(
        "UPDATE bookings SET payment_status = 'paid', status = 'confirmed', provider_reference = $1 WHERE id = $2 AND user_id = $3",
        [razorpayPaymentId, bookingId, request.user!.id],
      );
    } else if (payment.status !== 'SUCCESS') {
      await client.query('ROLLBACK');
      return response.status(409).json({ error: 'This payment can no longer be completed.' });
    }
    await client.query('COMMIT');
    return response.json({ status: 'SUCCESS', bookingId });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return next(error);
  } finally {
    client.release();
  }
});

export const bookingPaymentsRouter = router;