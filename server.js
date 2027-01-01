
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const WITHDRAW_API_KEY = process.env.WITHDRAW_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

const AT_USERNAME = process.env.AT_USERNAME;
const AT_API_KEY = process.env.AT_API_KEY;
const AT_CALLER_ID = process.env.AT_CALLER_ID;

const RATE_PER_MIN = 22;
const RATE_PER_SEC = RATE_PER_MIN / 60;
const PROVIDER_RATE_PER_MIN = Number(process.env.PROVIDER_RATE_PER_MIN || 20);

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

function normalizeNgPhone(phone) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+234')) return digits;
  if (digits.startsWith('234')) return `+${digits}`;
  if (digits.startsWith('0') && digits.length === 11) return `+234${digits.slice(1)}`;
  return digits;
}

// 1. Paystack Webhook (RAW BODY kafin express.json)
app.post(
  '/webhooks/paystack',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      const signature = req.headers['x-paystack-signature'];
      if (!PAYSTACK_SECRET_KEY || !signature) {
        return res.status(401).send('Missing signature');
      }

      const expectedHash = crypto
        .createHmac('sha512', PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest('hex');

      if (expectedHash !== signature) {
        return res.status(401).send('Invalid signature');
      }

      const event = JSON.parse(req.body.toString('utf8'));

      if (event.event === 'charge.success') {
        const data = event.data || {};
        const reference = data.reference;
        const amountNaira = Number(data.amount || 0) / 100;

        const metadata = data.metadata || {};
        const userId = metadata.user_id || null;
        const authUserId = metadata.auth_user_id || userId;
        const email = data.customer?.email || '';

        if (reference && amountNaira > 0) {
          if (authUserId) {
            const { error } = await supabase.rpc('credit_wallet_from_paystack', {
              p_auth_user_id: authUserId,
              p_reference: reference,
              p_amount_naira: amountNaira,
              p_email: email,
              p_channel: data.channel || 'paystack',
            });

            if (error) {
              console.error('Credit RPC error:', error.message);
              return res.status(500).send('DB error');
            }
          } else {
            console.warn(
              'Webhook missing metadata user_id/auth_user_id for ref:',
              reference,
              'email:',
              email
            );
          }
        }
      }

      return res.status(200).send('OK');
    } catch (err) {
      console.error('Webhook error:', err.message);
      return res.status(500).send('Server error');
    }
  }
);

// CORS don CodePen / frontend ya iya kira zuwa Render
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-api-key');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// JSON parser ga sauran routes
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health check
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'murya-call-backend' });
});

// Fara kiran SIM ta Africa's Talking
app.post('/api/calls/sim/start', async (req, res) => {
  try {
    const { murya_number, user_id, to } = req.body || {};
    const ownerId = user_id || murya_number;
    const toNumber = normalizeNgPhone(to);
    const fromNumber = normalizeNgPhone(AT_CALLER_ID);

    if (!ownerId || !toNumber) {
      return res.status(400).json({
        ok: false,
        error: 'murya_number/user_id da to suna da muhimmanci',
      });
    }

    if (!AT_USERNAME || !AT_API_KEY || !fromNumber) {
      return res.status(500).json({
        ok: false,
        error: 'Ba a cika AT_USERNAME, AT_API_KEY, ko AT_CALLER_ID ba',
      });
    }

    // Duba walat kafin jawo kiran SIM
    const { data: wallet, error: walletErr } = await supabase
      .from('wallets')
      .select('balance')
      .eq('user_id', ownerId)
      .single();

    if (walletErr || !wallet) {
      return res.status(404).json({ ok: false, error: 'Wallet not found' });
    }

    const balance = Number(wallet.balance || 0);
    if (balance <= 0) {
      return res.status(400).json({ ok: false, error: 'Insufficient balance' });
    }

    const isSandbox = AT_USERNAME.toLowerCase() === 'sandbox';
    const voiceUrl = isSandbox
      ? 'https://voice.sandbox.africastalking.com/call'
      : 'https://voice.africastalking.com/call';

    const params = new URLSearchParams({
      username: AT_USERNAME,
      to: toNumber,
      from: fromNumber,
    });

    const atRes = await fetch(voiceUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        apiKey: AT_API_KEY,
      },
      body: params.toString(),
    });

    const providerResponse = await atRes.json().catch(() => ({}));

    if (!atRes.ok) {
      return res.status(atRes.status).json({
        ok: false,
        error: "Africa's Talking call request failed",
        details: providerResponse,
      });
    }

    return res.status(200).json({
      ok: true,
      sandbox: isSandbox,
      murya_number: ownerId,
      to: toNumber,
      max_seconds: Math.floor(balance / RATE_PER_SEC),
      provider_response: providerResponse,
    });
  } catch (err) {
    console.error('SIM start error:', err.message);
    return res.status(500).json({ ok: false, error: 'Server error starting SIM call' });
  }
});

// Webhook na yanayin kira daga Africa's Talking
app.post('/api/calls/sim/events', (req, res) => {
  console.log('AT call event:', req.body);
  return res.status(200).send('OK');
});

// 2. Fara kira + lissafa maxSeconds (auto-hangup)
app.post('/api/call/start', async (req, res) => {
  try {
    const { user_id } = req.body || {};
    if (!user_id) {
      return res.status(400).json({ error: 'user_id is required' });
    }

    const { data: wallet, error } = await supabase
      .from('wallets')
      .select('balance')
      .eq('user_id', user_id)
      .single();

    if (error || !wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const balance = Number(wallet.balance || 0);
    const maxSeconds = balance > 0 ? Math.floor(balance / RATE_PER_SEC) : 0;

    if (maxSeconds < 1) {
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    return res.status(200).json({
      call_allowed: true,
      max_seconds: maxSeconds,
    });
  } catch (err) {
    console.error('Call start error:', err.message);
    return res.status(500).json({ error: 'Unable to start call' });
  }
});

// 3. Kammala kira + cire kudi da dakiqa (dawo da balance kawai)
app.post('/api/call/end', async (req, res) => {
  try {
    const { user_id, call_ref, duration_seconds, max_seconds } = req.body || {};

    const rawSeconds = Math.max(0, Math.floor(Number(duration_seconds) || 0));
    const capSeconds =
      max_seconds && Number(max_seconds) > 0
        ? Math.min(rawSeconds, Math.floor(Number(max_seconds)))
        : rawSeconds;

    if (capSeconds <= 0) {
      const { data: wallet } = await supabase
        .from('wallets')
        .select('balance')
        .eq('user_id', user_id)
        .single();

      return res.status(200).json({
        status: 'ended',
        balance: Number(wallet?.balance || 0),
      });
    }

    const { data, error } = await supabase.rpc('charge_call_per_second', {
      p_user_id: user_id,
      p_call_ref: call_ref,
      p_seconds: capSeconds,
      p_provider_rate_per_min: PROVIDER_RATE_PER_MIN,
    });

    if (error) {
      console.error('Charge RPC error:', error.message);
      return res.status(400).json({ error: 'Unable to complete call billing' });
    }

    return res.status(200).json({
      status: 'ended',
      balance: Number(data?.[0]?.new_balance ?? 0),
    });
  } catch (err) {
    console.error('Call end error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// 4. Withdrawal API (kare da x-api-key)
app.post('/api/withdraw', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    if (!WITHDRAW_API_KEY || apiKey !== WITHDRAW_API_KEY) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { user_id, amount_ngn, recipient_code, reason } = req.body || {};
    const amount = Number(amount_ngn || 0);

    if (!user_id || !recipient_code || amount <= 0) {
      return res.status(400).json({ error: 'Invalid withdrawal request' });
    }

    const reference = `wd_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const paystackRes = await fetch('https://api.paystack.co/transfer', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: 'balance',
        amount: Math.round(amount * 100),
        recipient: recipient_code,
        reference,
        reason: reason || 'Murya Call withdrawal',
      }),
    });

    const paystackJson = await paystackRes.json();

    if (!paystackRes.ok || !paystackJson.status) {
      return res.status(400).json({
        error: paystackJson.message || 'Transfer failed',
      });
    }

    await supabase.from('withdrawals').insert({
      user_id,
      reference,
      transfer_code: paystackJson.data?.transfer_code || null,
      amount_ngn: amount,
      fee_ngn: 0,
      status: 'processing',
    });

    return res.status(200).json({
      status: 'processing',
      reference,
    });
  } catch (err) {
    console.error('Withdraw error:', err.message);
    return res.status(500).json({ error: 'Withdrawal error' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const WITHDRAW_API_KEY = process.env.WITHDRAW_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

const RATE_PER_MIN = 22;
const RATE_PER_SEC = RATE_PER_MIN / 60;
const PROVIDER_RATE_PER_MIN = Number(process.env.PROVIDER_RATE_PER_MIN || 20);

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

// 1. Paystack Webhook (RAW BODY kafin express.json)
app.post(
  '/webhooks/paystack',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      const signature = req.headers['x-paystack-signature'];
      if (!PAYSTACK_SECRET_KEY || !signature) {
        return res.status(401).send('Missing signature');
      }

      const expectedHash = crypto
        .createHmac('sha512', PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest('hex');

      if (expectedHash !== signature) {
        return res.status(401).send('Invalid signature');
      }

      const event = JSON.parse(req.body.toString('utf8'));

      if (event.event === 'charge.success') {
        const data = event.data || {};
        const reference = data.reference;
        const amountNaira = Number(data.amount || 0) / 100;

        const metadata = data.metadata || {};
        const userId = metadata.user_id || null;
        const authUserId = metadata.auth_user_id || userId;
        const email = data.customer?.email || '';

        if (reference && amountNaira > 0) {
          if (authUserId) {
            const { error } = await supabase.rpc('credit_wallet_from_paystack', {
              p_auth_user_id: authUserId,
              p_reference: reference,
              p_amount_naira: amountNaira,
              p_email: email,
              p_channel: data.channel || 'paystack',
            });

            if (error) {
              console.error('Credit RPC error:', error.message);
              return res.status(500).send('DB error');
            }
          } else {
            console.warn(
              'Webhook missing metadata user_id/auth_user_id for ref:',
              reference,
              'email:',
              email
            );
          }
        }
      }

      return res.status(200).send('OK');
    } catch (err) {
      console.error('Webhook error:', err.message);
      return res.status(500).send('Server error');
    }
  }
);

// JSON parser ga sauran routes
app.use(express.json());

// Health check
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'murya-call-backend' });
});

// 2. Fara kira + lissafa maxSeconds (auto-hangup)
app.post('/api/call/start', async (req, res) => {
  try {
    const { user_id } = req.body || {};
    if (!user_id) {
      return res.status(400).json({ error: 'user_id is required' });
    }

    const { data: wallet, error } = await supabase
      .from('wallets')
      .select('balance')
      .eq('user_id', user_id)
      .single();

    if (error || !wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const balance = Number(wallet.balance || 0);
    const maxSeconds = balance > 0 ? Math.floor(balance / RATE_PER_SEC) : 0;

    if (maxSeconds < 1) {
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    return res.status(200).json({
      call_allowed: true,
      max_seconds: maxSeconds,
    });
  } catch (err) {
    console.error('Call start error:', err.message);
    return res.status(500).json({ error: 'Unable to start call' });
  }
});

// 3. Kammala kira + cire kudi da dakiqa (dawo da balance kawai)
app.post('/api/call/end', async (req, res) => {
  try {
    const { user_id, call_ref, duration_seconds, max_seconds } = req.body || {};

    const rawSeconds = Math.max(0, Math.floor(Number(duration_seconds) || 0));
    const capSeconds =
      max_seconds && Number(max_seconds) > 0
        ? Math.min(rawSeconds, Math.floor(Number(max_seconds)))
        : rawSeconds;

    if (capSeconds <= 0) {
      const { data: wallet } = await supabase
        .from('wallets')
        .select('balance')
        .eq('user_id', user_id)
        .single();

      return res.status(200).json({
        status: 'ended',
        balance: Number(wallet?.balance || 0),
      });
    }

    const { data, error } = await supabase.rpc('charge_call_per_second', {
      p_user_id: user_id,
      p_call_ref: call_ref,
      p_seconds: capSeconds,
      p_provider_rate_per_min: PROVIDER_RATE_PER_MIN,
    });

    if (error) {
      console.error('Charge RPC error:', error.message);
      return res.status(400).json({ error: 'Unable to complete call billing' });
    }

    return res.status(200).json({
      status: 'ended',
      balance: Number(data?.[0]?.new_balance ?? 0),
    });
  } catch (err) {
    console.error('Call end error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// 4. Withdrawal API (kare da x-api-key)
app.post('/api/withdraw', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    if (!WITHDRAW_API_KEY || apiKey !== WITHDRAW_API_KEY) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { user_id, amount_ngn, recipient_code, reason } = req.body || {};
    const amount = Number(amount_ngn || 0);

    if (!user_id || !recipient_code || amount <= 0) {
      return res.status(400).json({ error: 'Invalid withdrawal request' });
    }

    const reference = `wd_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const paystackRes = await fetch('https://api.paystack.co/transfer', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: 'balance',
        amount: Math.round(amount * 100),
        recipient: recipient_code,
        reference,
        reason: reason || 'Murya Call withdrawal',
      }),
    });

    const paystackJson = await paystackRes.json();

    if (!paystackRes.ok || !paystackJson.status) {
      return res.status(400).json({
        error: paystackJson.message || 'Transfer failed',
      });
    }

    await supabase.from('withdrawals').insert({
      user_id,
      reference,
      transfer_code: paystackJson.data?.transfer_code || null,
      amount_ngn: amount,
      fee_ngn: 0,
      status: 'processing',
    });

    return res.status(200).json({
      status: 'processing',
      reference,
    });
  } catch (err) {
    console.error('Withdraw error:', err.message);
    return res.status(500).json({ error: 'Withdrawal error' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
