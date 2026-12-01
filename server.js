const express = require('express');
const http = require('http');
const { Server } = require('ws');
const bodyParser = require('body-parser');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(bodyParser.json());
app.use(cors());

const server = http.createServer(app);
const wss = new Server({ server });

// Ajiye mai amfani da WebSocket dinsa
let users = {};

// Supabase connection (yana karbar SUPABASE_URL da SUPABASE_SECRET_KEY daga Render)
const supabaseUrl = process.env.SUPABASE_URL || 'https://ptpjbcspbsarmwxrmmmc.supabase.co';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '';
const supabase = supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

// Africa's Talking environment variables
const atUsername = (process.env.AT_USERNAME || '').trim();
const atApiKey = (process.env.AT_API_KEY || '').trim();
const atCallerId = (process.env.AT_CALLER_ID || '').trim();

function normalizePhoneE164(num) {
  const clean = String(num || '').trim().replace(/\s+/g, '');
  if (!clean) return '';
  if (clean.startsWith('+')) return clean;
  if (clean.startsWith('234')) return '+' + clean;
  if (clean.startsWith('0')) return '+234' + clean.slice(1);
  return '+234' + clean;
}

// Karbo ko kirkiro asusun mai amfani a table din call_accounts na Supabase
async function getOrCreateAccount(phone, initialBalance = 100) {
  if (!supabase) {
    return { phone, balance: initialBalance, last_called: null, last_status: 'memory_only' };
  }

  const { data: existing, error: fetchError } = await supabase
    .from('call_accounts')
    .select('*')
    .eq('phone', phone)
    .maybeSingle();

  if (fetchError) {
    console.error('Supabase fetch error:', fetchError.message);
    return { phone, balance: initialBalance, last_called: null, last_status: 'db_error' };
  }

  if (existing) {
    return existing;
  }

  const { data: created, error: insertError } = await supabase
    .from('call_accounts')
    .insert([{
      phone,
      balance: initialBalance,
      last_called: null,
      last_status: 'registered'
    }])
    .select()
    .single();

  if (insertError) {
    console.error('Supabase insert error:', insertError.message);
    return { phone, balance: initialBalance, last_called: null, last_status: 'db_error' };
  }

  return created;
}

// Sabunta balance da bayanin kira a table din call_accounts
async function updateAccountAfterCall(phone, cost, status) {
  const currentAccount = await getOrCreateAccount(phone, 100);
  const currentBalance = Number(currentAccount.balance || 0);
  const numericCost = Number(cost || 0);
  const newBalance = Math.max(0, currentBalance - numericCost);

  if (!supabase) {
    return { ...currentAccount, balance: newBalance, last_called: new Date().toISOString(), last_status: status };
  }

  const query = supabase.from('call_accounts').update({
    balance: newBalance,
    last_called: new Date().toISOString(),
    last_status: status
  });

  if (currentAccount.id) {
    query.eq('id', currentAccount.id);
  } else {
    query.eq('phone', phone);
  }

  const { data: updated, error } = await query.select().single();

  if (error) {
    console.error('Supabase update error:', error.message);
    return { ...currentAccount, balance: newBalance, last_called: new Date().toISOString(), last_status: status };
  }

  return updated;
}

async function placeAfricaTalkingCall(toNumber) {
  if (!atUsername || !atApiKey) {
    throw new Error('Ba a saita AT_USERNAME ko AT_API_KEY a Render ba.');
  }

  const normalizedTo = normalizePhoneE164(toNumber);
  if (!normalizedTo) {
    throw new Error('Babu lambar waya mai inganci.');
  }

  const effectiveCallerId = atCallerId || '+2347013833786';
  const normalizedFrom = normalizePhoneE164(effectiveCallerId);
  if (!normalizedFrom) {
    throw new Error('Ba a saita AT_CALLER_ID a Render ba.');
  }

  const cleanUsername = String(atUsername).trim().toLowerCase();
  const isSandbox = cleanUsername === 'sandbox';
  const endpointsToTry = isSandbox
    ? [
        'https://voice.sandbox.africastalking.com/call',
        'https://voice.africastalking.com/call'
      ]
    : ['https://voice.africastalking.com/call'];

  const params = new URLSearchParams({
    username: cleanUsername,
    from: normalizedFrom,
    to: normalizedTo
  });

  let lastError = null;

  for (const endpoint of endpointsToTry) {
    try {
      console.log('AT CALLING ENDPOINT:', endpoint);

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          apiKey: atApiKey,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: params.toString()
      });

      const rawText = await response.text();
      console.log('AT DEBUG:', {
        endpoint,
        username: cleanUsername,
        apiKeyLen: atApiKey.length,
        apiKeyStartEnd: atApiKey ? `${atApiKey.slice(0, 6)}...${atApiKey.slice(-4)}` : 'EMPTY',
        params: params.toString(),
        status: response.status,
        rawText
      });

      if (!response.ok) {
        console.error('AT Error:', response.status, rawText);
        throw new Error(`Africa's Talking (${response.status}): ${rawText}`);
      }

      try {
        return rawText ? JSON.parse(rawText) : {};
      } catch (_) {
        return { raw: rawText };
      }
    } catch (err) {
      lastError = err;
      console.error(
        'AT Endpoint Failed:',
        endpoint,
        err && err.code ? err.code : '',
        err && err.message ? err.message : err
      );
    }
  }

  throw lastError || new Error("An kasa tuntubar Africa's Talking.");
}

wss.on('connection', (ws) => {
  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg);

      // Lokacin da mai amfani ya shiga app
      if (data.action === 'register') {
        let ph = data.phone ? data.phone.trim() : '07060838340';
        ws.phone = ph;
        users[ph] = ws;

        const account = await getOrCreateAccount(ph, 100);

        ws.send(JSON.stringify({
          action: 'registered',
          phone: ph,
          balance: Number(account.balance ?? 100)
        }));
      } else if (data.action === 'make_call' || data.action === 'call') {
        const caller = data.caller || data.from || ws.phone || '07060838340';
        const targetNum = data.target || data.to;

        if (!targetNum) {
          ws.send(JSON.stringify({ action: 'error', message: 'Babu lambar da za a kira.' }));
          return;
        }

        const account = await getOrCreateAccount(caller, 100);
        const currentBalance = Number(account.balance || 0);

        if (currentBalance < 20) {
          ws.send(JSON.stringify({ action: 'error', message: 'Kudi sun kare a wallet dinka.' }));
          return;
        }

        try {
          const atResult = await placeAfricaTalkingCall(targetNum);
          const updatedAccount = await updateAccountAfterCall(caller, 20, `call_sim:${targetNum}`);
          const updatedBalance = Number(updatedAccount.balance ?? Math.max(0, currentBalance - 20));

          ws.send(JSON.stringify({
            action: 'balance-update',
            newBalance: updatedBalance
          }));

          ws.send(JSON.stringify({
            action: 'call_initiated',
            provider: 'africas_talking',
            data: atResult,
            newBalance: updatedBalance
          }));
        } catch (err) {
          await updateAccountAfterCall(caller, 0, 'call_sim_failed');
          console.log('Kuskuren Africa s Talking (WS):', err.message);
          ws.send(JSON.stringify({
            action: 'error',
            message: err.message || 'An samu kuskure wajen fara kira.'
          }));
        }
        return;
      } else if (data.action === 'call-request') {
        let caller = data.callerNumber;
        let recv = data.receiverNumber;

        const account = await getOrCreateAccount(caller, 100);
        const currentBalance = Number(account.balance || 0);

        if (currentBalance < 20) {
          ws.send(JSON.stringify({ action: 'error', message: 'Kudi sun kare a wallet dinka.' }));
          return;
        }

        if (users[recv]) {
          const updatedAccount = await updateAccountAfterCall(caller, 20, `voip_call:${recv}`);
          const updatedBalance = Number(updatedAccount.balance ?? Math.max(0, currentBalance - 20));

          ws.send(JSON.stringify({
            action: 'balance-update',
            newBalance: updatedBalance
          }));

          // Sanar da wanda ake kira cewa ana kiransa
          users[recv].send(JSON.stringify({
            action: 'incoming_call',
            callerNumber: caller,
            signalData: data.signalData
          }));
        } else {
          await updateAccountAfterCall(caller, 0, 'voip_offline');
          ws.send(JSON.stringify({
            action: 'error',
            message: 'Wannan lamba bata kan layin yanar gizo a yanzu.'
          }));
        }
      } else if (data.action === 'signal') {
        // Aika sakonni tsakanin masu kira (Signaling)
        if (users[data.targetId]) {
          users[data.targetId].send(JSON.stringify({
            action: 'signal',
            signalData: data.signalData,
            senderId: data.senderId
          }));
        }
      }
    } catch (e) {
      console.log('Kuskure:', e);
    }
  });

  ws.on('close', () => {
    if (ws.phone) {
      delete users[ws.phone];
    }
  });
});

// Express POST API don ainihin kiran waje
app.post('/make-call', async (req, res) => {
  const { caller, recipient } = req.body;
  console.log(`An karbi bukatar kira daga ${caller} zuwa ga ${recipient}`);
  try {
    if (!recipient) {
      return res.status(400).json({
        success: false,
        message: 'Babu lambar mai karba.'
      });
    }

    let updatedBalance = null;
    if (caller) {
      const account = await getOrCreateAccount(caller, 100);
      const currentBalance = Number(account.balance || 0);
      if (currentBalance < 20) {
        return res.status(402).json({
          success: false,
          message: 'Kudi sun kare a wallet dinka.'
        });
      }
    }

    const result = await placeAfricaTalkingCall(recipient);

    if (caller) {
      const updated = await updateAccountAfterCall(caller, 20, `api_call:${recipient}`);
      updatedBalance = Number(updated.balance ?? 0);
    }

    res.json({
      success: true,
      message: 'An fara kiran layin a waje.',
      newBalance: updatedBalance,
      callData: result
    });
  } catch (error) {
    if (caller) {
      await updateAccountAfterCall(caller, 0, 'api_call_failed');
    }
    console.error('Kuskuren kira:', error);
    res.status(500).json({
      success: false,
      message: error.message || "An samu kuskure wajen fara kira Africa's Talking."
    });
  }
});

app.get('/', (req, res) => {
  res.send('Murya Call Backend na aiki da Africa s Talking.');
});

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

