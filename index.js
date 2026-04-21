const express = require('express');
const cron = require('node-cron');
const { createClient } = require('@supabase/supabase-js');
const fetch = require('node-fetch');
const crypto = require('crypto');

const app = express();
app.use(express.json());

// ── ENV VARIABLES ──
const PAGE_TOKEN = process.env.MESSENGER_PAGE_ACCESS_TOKEN;
const VERIFY_TOKEN = process.env.MESSENGER_VERIFY_TOKEN;
const APP_SECRET = process.env.MESSENGER_APP_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ════════════════════════════════════════
// SEND MESSAGE TO PERSONAL MESSENGER INBOX
// ════════════════════════════════════════
async function sendMessage(psid, text) {
  const url = `https://graph.facebook.com/v18.0/me/messages?access_token=${PAGE_TOKEN}`;
  const body = {
    recipient: { id: psid },
    message: { text },
    messaging_type: 'MESSAGE_TAG',
    tag: 'CONFIRMED_EVENT_UPDATE'
  };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    
    // Log to DB
    await supabase.from('messenger_logs').insert({
      psid,
      direction: 'outbound',
      message_text: text,
      status: res.ok ? 'sent' : 'failed',
      error: res.ok ? null : JSON.stringify(data)
    });
    
    console.log(`Sent to ${psid}:`, res.ok ? 'OK' : data);
  } catch (err) {
    console.error('Send error:', err);
  }
}

// Broadcast to all members of a household
async function broadcast(householdId, message) {
  const { data: members } = await supabase
    .from('members')
    .select('messenger_psid, name')
    .eq('household_id', householdId)
    .not('messenger_psid', 'is', null);

  if (!members || members.length === 0) return;

  for (const member of members) {
    await sendMessage(member.messenger_psid, message);
    await new Promise(r => setTimeout(r, 200));
  }
}

// ════════════════════════════════════════
// INTENT PARSER
// ════════════════════════════════════════
function parseBengaliNumber(str) {
  const map = {'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'};
  const normalized = str.replace(/[০-৯]/g, d => map[d] || d);
  const match = normalized.match(/[\d.]+/);
  return match ? parseFloat(match[0]) : 0;
}

function parseIntent(text) {
  const t = text.toLowerCase().trim();

  if (/^(yes|y|hya|ha|হ্যাঁ|হ্যা|হ্যা|ok|হবে|দিব|খাবো|জি|sure|confirm)$/i.test(t))
    return { intent: 'meal_yes' };

  if (/^(no|n|na|না|nai|নাই|off|বন্ধ|নেই|খাবো না|থাকবো না)$/i.test(t))
    return { intent: 'meal_no' };

  if (/(বাজার|bazar|bazaar)/i.test(t) && /\d|[০-৯]/.test(t) && t.includes(','))
    return parseBazarItemized(text);

  if (/(বাজার|bazar|bazaar)/i.test(t) && /\d|[০-৯]/.test(t))
    return { intent: 'bazar_quick', total: parseBengaliNumber(t) };

  if (/(meal off|মিল বন্ধ|off রাখো|থাকবো না|যাচ্ছি)/i.test(t))
    return parseAdvanceOff(text);

  if (/(meal on|চালু|ফিরে|back|এসেছি)/i.test(t))
    return { intent: 'advance_on' };

  if (/(balance|হিসাব|কত|summary|হিসেব)/i.test(t))
    return { intent: 'balance_query' };

  if (/(help|সাহায্য|commands)/i.test(t))
    return { intent: 'help' };

  return { intent: 'unknown', raw: text };
}

function parseBazarItemized(text) {
  const items = [];
  const parts = text.split(',');
  for (const part of parts) {
    const numMatch = part.match(/[\d.]+/g);
    if (!numMatch) continue;
    const cost = parseFloat(numMatch[numMatch.length - 1]);
    const nameMatch = part.trim().match(/^[^\d]+/);
    const name = nameMatch ? nameMatch[0].trim()
      .replace(/(বাজার|bazar)/i, '').trim() : 'item';
    items.push({ name, cost });
  }
  const total = items.reduce((s, i) => s + i.cost, 0);
  return { intent: 'bazar_itemized', items, total };
}

function parseAdvanceOff(text) {
  const from = new Date();
  const to = new Date();
  const dayMatch = text.match(/(\d+)\s*(day|din|দিন)/i);
  if (dayMatch) to.setDate(to.getDate() + parseInt(dayMatch[1]));
  else to.setDate(to.getDate() + 1);
  return { intent: 'advance_off', from, to };
}

// ════════════════════════════════════════
// INTENT HANDLERS
// ════════════════════════════════════════
async function handleIntent(member, intent) {
  const psid = member.messenger_psid;

  // ── MEAL YES ──
  if (intent.intent === 'meal_yes') {
    const today = new Date().toISOString().split('T')[0];
    const { data: slot } = await supabase
      .from('meal_slots')
      .select('*')
      .eq('household_id', member.household_id)
      .eq('date', today)
      .single();

    if (!slot) {
      await sendMessage(psid, 'কোনো active meal slot নেই আজকে।');
      return;
    }

    await supabase.from('meal_confirmations').upsert({
      slot_id: slot.id,
      member_id: member.id,
      status: 'yes',
      confirmed_at: new Date().toISOString()
    }, { onConflict: 'slot_id,member_id' });

    await sendMessage(psid, `✅ Confirmed! আজকের ${slot.type === 'lunch' ? 'lunch' : 'dinner'}-এ তুমি আছো।`);
  }

  // ── MEAL NO ──
  else if (intent.intent === 'meal_no') {
    const today = new Date().toISOString().split('T')[0];
    const { data: slot } = await supabase
      .from('meal_slots')
      .select('*')
      .eq('household_id', member.household_id)
      .eq('date', today)
      .single();

    if (slot) {
      await supabase.from('meal_confirmations').upsert({
        slot_id: slot.id,
        member_id: member.id,
        status: 'no',
        confirmed_at: new Date().toISOString()
      }, { onConflict: 'slot_id,member_id' });
    }
    await sendMessage(psid, `❌ ঠিক আছে, আজকের meal-এ তুমি নেই।`);
  }

  // ── BAZAR QUICK ──
  else if (intent.intent === 'bazar_quick') {
    const today = new Date();
    const month = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}`;

    await supabase.from('grocery_logs').insert({
      household_id: member.household_id,
      member_id: member.id,
      total_amount: intent.total,
      source: 'messenger',
      logged_at: new Date().toISOString()
    });

    const { data: logs } = await supabase
      .from('grocery_logs')
      .select('total_amount')
      .eq('member_id', member.id)
      .gte('logged_at', `${month}-01`);

    const monthTotal = logs ? logs.reduce((s, l) => s + l.total_amount, 0) : intent.total;
    await sendMessage(psid,
      `✅ ৳${intent.total} বাজার add হয়েছে!\nএই মাসে তোমার মোট: ৳${monthTotal}`);
  }

  // ── BAZAR ITEMIZED ──
  else if (intent.intent === 'bazar_itemized') {
    await supabase.from('grocery_logs').insert({
      household_id: member.household_id,
      member_id: member.id,
      total_amount: intent.total,
      source: 'messenger',
      logged_at: new Date().toISOString()
    });

    let itemText = intent.items.map(i => `• ${i.name}: ৳${i.cost}`).join('\n');
    await sendMessage(psid,
      `✅ বাজার add হয়েছে!\n${itemText}\nমোট: ৳${intent.total}`);
  }

  // ── ADVANCE OFF ──
  else if (intent.intent === 'advance_off') {
    await supabase.from('advance_settings').upsert({
      member_id: member.id,
      off_from: intent.from.toISOString().split('T')[0],
      off_to: intent.to.toISOString().split('T')[0]
    }, { onConflict: 'member_id' });

    await sendMessage(psid,
      `✅ ঠিক আছে! ${intent.from.toLocaleDateString('bn-BD')} থেকে meal বন্ধ রাখা হলো।\nফিরে এলে "meal on" লেখো।`);
  }

  // ── ADVANCE ON ──
  else if (intent.intent === 'advance_on') {
    await supabase.from('advance_settings')
      .delete()
      .eq('member_id', member.id);
    await sendMessage(psid, `✅ Meal চালু হয়ে গেছে! কাল থেকে prompt পাবে।`);
  }

  // ── BALANCE ──
  else if (intent.intent === 'balance_query') {
    const today = new Date();
    const month = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}`;

    const { data: confirms } = await supabase
      .from('meal_confirmations')
      .select('*, meal_slots!inner(date, household_id)')
      .eq('member_id', member.id)
      .eq('status', 'yes')
      .gte('meal_slots.date', `${month}-01`);

    const { data: groceries } = await supabase
      .from('grocery_logs')
      .select('total_amount')
      .eq('member_id', member.id)
      .gte('logged_at', `${month}-01`);

    const meals = confirms ? confirms.length : 0;
    const grocery = groceries ? groceries.reduce((s, g) => s + g.total_amount, 0) : 0;

    await sendMessage(psid,
      `📊 এই মাসের হিসাব:\nMeal খেয়েছো: ${meals} বার\nবাজার দিয়েছো: ৳${grocery}\n\nবিস্তারিত dashboard-এ দেখো।`);
  }

  // ── HELP ──
  else if (intent.intent === 'help') {
    await sendMessage(psid,
      `MealMate commands:\n` +
      `YES / NO — meal confirm\n` +
      `বাজার 500tk — grocery log\n` +
      `বাজার চাল 2kg 100tk, ডাল 80tk — itemized\n` +
      `meal off 3 days — meal বন্ধ\n` +
      `meal on — meal চালু\n` +
      `balance — হিসাব দেখো\n` +
      `help — এই message`);
  }

  // ── UNKNOWN ──
  else {
    await sendMessage(psid,
      `বুঝলাম না। "help" লেখো commands দেখতে।`);
  }
}

// ════════════════════════════════════════
// WEBHOOK ROUTES
// ════════════════════════════════════════

// Verification
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified!');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// Receive messages
app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Always respond immediately

  const sig = req.headers['x-hub-signature-256'];
  const body = JSON.stringify(req.body);
  const expected = 'sha256=' + crypto
    .createHmac('sha256', APP_SECRET)
    .update(body)
    .digest('hex');
  if (sig !== expected) return;

  const entry = req.body.entry?.[0];
  if (!entry) return;

  const messaging = entry.messaging?.[0];
  if (!messaging) return;

  const psid = messaging.sender.id;

  // ── POSTBACK: member connecting via m.me link ──
  if (messaging.postback) {
    const ref = messaging.postback.referral?.ref || messaging.postback.payload || '';
    if (ref.startsWith('member_')) {
      const memberId = ref.replace('member_', '');
      await supabase.from('members').update({
        messenger_psid: psid,
        messenger_linked_at: new Date().toISOString()
      }).eq('id', memberId);

      const { data: member } = await supabase
        .from('members').select('name').eq('id', memberId).single();

      await sendMessage(psid,
        `স্বাগতম ${member?.name || ''}! 🎉\n` +
        `তুমি এখন MealMate-এ connected।\n\n` +
        `আমি তোমাকে এখানে message করবো:\n` +
        `• প্রতিদিন meal confirmation\n` +
        `• বাজার reminder\n` +
        `• মাস শেষে bill\n\n` +
        `"help" লেখো commands দেখতে।`);
    }
    return;
  }

  // ── TEXT MESSAGE ──
  if (messaging.message?.text) {
    const text = messaging.message.text.trim();

    const { data: member } = await supabase
      .from('members')
      .select('*, households(*)')
      .eq('messenger_psid', psid)
      .single();

    if (!member) {
      await sendMessage(psid,
        'তোমাকে চিনতে পারছি না।\nMealMate dashboard থেকে connect link নাও।');
      return;
    }

    // Log incoming message
    await supabase.from('messenger_logs').insert({
      household_id: member.household_id,
      member_id: member.id,
      psid,
      direction: 'inbound',
      message_text: text,
      status: 'received'
    });

    const intent = parseIntent(text);
    await handleIntent(member, intent);
  }
});

// ════════════════════════════════════════
// SCHEDULED CRON JOBS
// ════════════════════════════════════════

// Every minute check which households need triggers
cron.schedule('* * * * *', async () => {
  const now = new Date();
  const currentTime = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  const today = now.toISOString().split('T')[0];

  const { data: households } = await supabase
    .from('households')
    .select('*')
    .eq('is_active', true);

  if (!households) return;

  for (const h of households) {

    // ── LUNCH PROMPT ──
    if (h.lunch_enabled && currentTime === h.lunch_prompt_time) {
      // Create meal slot
      await supabase.from('meal_slots').upsert({
        household_id: h.id,
        date: today,
        type: 'lunch',
        deadline: h.lunch_deadline,
        cooking_status: null
      }, { onConflict: 'household_id,date,type' });

      await broadcast(h.id,
        `🍽️ MealMate — আজকে Lunch?\n\n` +
        `YES ✅ লিখলে খাবে\n` +
        `NO ❌ লিখলে বাদ\n\n` +
        `⏰ Deadline: ${h.lunch_deadline}\n` +
        `Reply না করলে auto-confirm হবে`);
    }

    // ── LUNCH REMINDER ──
    const lunchReminderTime = subtractMins(h.lunch_deadline, h.lunch_reminder_mins || 30);
    if (h.lunch_enabled && currentTime === lunchReminderTime) {
      const { data: slot } = await supabase
        .from('meal_slots')
        .select('id')
        .eq('household_id', h.id)
        .eq('date', today)
        .eq('type', 'lunch')
        .single();

      if (slot) {
        const { data: confirmed } = await supabase
          .from('meal_confirmations')
          .select('member_id')
          .eq('slot_id', slot.id);

        const confirmedIds = confirmed ? confirmed.map(c => c.member_id) : [];

        const { data: members } = await supabase
          .from('members')
          .select('messenger_psid, name')
          .eq('household_id', h.id)
          .not('messenger_psid', 'is', null);

        for (const m of (members || [])) {
          if (!confirmedIds.includes(m.id)) {
            await sendMessage(m.messenger_psid,
              `⏰ ${m.name}, ${h.lunch_reminder_mins} মিনিট বাকি!\nLunch খাবে? YES বা NO লেখো।`);
            await new Promise(r => setTimeout(r, 200));
          }
        }
      }
    }

    // ── LUNCH AUTO-CONFIRM ──
    if (h.lunch_enabled && currentTime === h.lunch_deadline) {
      const { data: slot } = await supabase
        .from('meal_slots')
        .select('id')
        .eq('household_id', h.id)
        .eq('date', today)
        .eq('type', 'lunch')
        .single();

      if (slot) {
        const { data: confirmed } = await supabase
          .from('meal_confirmations')
          .select('member_id')
          .eq('slot_id', slot.id);

        const confirmedIds = confirmed ? confirmed.map(c => c.member_id) : [];

        const { data: members } = await supabase
          .from('members')
          .select('*')
          .eq('household_id', h.id)
          .not('messenger_psid', 'is', null);

        for (const m of (members || [])) {
          if (!confirmedIds.includes(m.id)) {
            await supabase.from('meal_confirmations').insert({
              slot_id: slot.id,
              member_id: m.id,
              status: 'auto',
              confirmed_at: new Date().toISOString()
            });
            await sendMessage(m.messenger_psid,
              `ℹ️ তোমাকে আজকের lunch-এ auto-confirm করা হয়েছে।\nনা খেলে এখনই NO লেখো।`);
            await new Promise(r => setTimeout(r, 200));
          }
        }
      }
    }

    // ── DINNER PROMPT ──
    if (h.dinner_enabled && currentTime === h.dinner_prompt_time) {
      await supabase.from('meal_slots').upsert({
        household_id: h.id,
        date: today,
        type: 'dinner',
        deadline: h.dinner_deadline,
        cooking_status: null
      }, { onConflict: 'household_id,date,type' });

      await broadcast(h.id,
        `🍽️ MealMate — আজকে Dinner?\n\n` +
        `YES ✅ লিখলে খাবে\n` +
        `NO ❌ লিখলে বাদ\n\n` +
        `⏰ Deadline: ${h.dinner_deadline}\n` +
        `Reply না করলে auto-confirm হবে`);
    }

    // ── DINNER AUTO-CONFIRM ──
    if (h.dinner_enabled && currentTime === h.dinner_deadline) {
      const { data: slot } = await supabase
        .from('meal_slots')
        .select('id')
        .eq('household_id', h.id)
        .eq('date', today)
        .eq('type', 'dinner')
        .single();

      if (slot) {
        const { data: confirmed } = await supabase
          .from('meal_confirmations')
          .select('member_id')
          .eq('slot_id', slot.id);

        const confirmedIds = confirmed ? confirmed.map(c => c.member_id) : [];

        const { data: members } = await supabase
          .from('members')
          .select('*')
          .eq('household_id', h.id)
          .not('messenger_psid', 'is', null);

        for (const m of (members || [])) {
          if (!confirmedIds.includes(m.id)) {
            await supabase.from('meal_confirmations').insert({
              slot_id: slot.id,
              member_id: m.id,
              status: 'auto',
              confirmed_at: new Date().toISOString()
            });
            await sendMessage(m.messenger_psid,
              `ℹ️ তোমাকে আজকের dinner-এ auto-confirm করা হয়েছে।\nনা খেলে এখনই NO লেখো।`);
            await new Promise(r => setTimeout(r, 200));
          }
        }
      }
    }

    // ── BAZAR REMINDER ──
    if (currentTime === (h.bazar_reminder_time || '21:00')) {
      const { data: members } = await supabase
        .from('members')
        .select('*')
        .eq('household_id', h.id)
        .not('messenger_psid', 'is', null);

      const days = h.bazar_reminder_days || 3;
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);

      for (const m of (members || [])) {
        const { data: lastLog } = await supabase
          .from('grocery_logs')
          .select('logged_at')
          .eq('member_id', m.id)
          .order('logged_at', { ascending: false })
          .limit(1)
          .single();

        const needsReminder = !lastLog ||
          new Date(lastLog.logged_at) < cutoff;

        if (needsReminder) {
          await sendMessage(m.messenger_psid,
            `💰 ${m.name}, সম্প্রতি বাজার করেছো?\n\nলিখো:\nবাজার 500tk\nবা:\nবাজার চাল 2kg 100tk, ডাল 80tk`);
          await new Promise(r => setTimeout(r, 200));
        }
      }
    }
  }
}, { timezone: 'Asia/Dhaka' });

// ── Helper ──
function subtractMins(timeStr, mins) {
  const [h, m] = timeStr.split(':').map(Number);
  const total = h * 60 + m - mins;
  const newH = Math.floor(((total % 1440) + 1440) % 1440 / 60);
  const newM = ((total % 1440) + 1440) % 1440 % 60;
  return `${String(newH).padStart(2,'0')}:${String(newM).padStart(2,'0')}`;
}

// ════════════════════════════════════════
// START SERVER
// ════════════════════════════════════════
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`MealMate Bot running on port ${PORT}`);
  console.log('Scheduler active — Asia/Dhaka timezone');
});
