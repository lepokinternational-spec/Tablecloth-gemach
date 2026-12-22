const ALLOWED_ORIGINS = new Set([
  "http://tcgemach.co.uk",
  "http://www.tcgemach.co.uk",
  "https://tcgemach.co.uk",
  "https://www.tcgemach.co.uk",
]);
const MAIN_ADMIN_EMAIL = "linencollection29@gmail.com";
const MIRI_ADMIN_EMAIL = "linencollection11@gmail.com";

const DEFAULT_ADMINS = [
  { name: "Shifra Koppel", email: "linencollection29@gmail.com", role: "super", envPassword: "ADMIN_TOKEN" },
  { name: "Miri Grossnass", email: MIRI_ADMIN_EMAIL, role: "admin", envPassword: "MIRI_ADMIN_TOKEN" },
];

const DEFAULT_OWNERS = {
  whitechaircovers: MIRI_ADMIN_EMAIL,
  goldchargers: MAIN_ADMIN_EMAIL,
};

const EMAIL_ALIASES = {
  "mirikoppel10@gmail.com": MIRI_ADMIN_EMAIL,
  "linencollection11@gmail.com": MIRI_ADMIN_EMAIL,
};
const EMAIL_RETRY_QUEUE_KEY = "EMAIL_RETRY_QUEUE";
const CATALOG_CONFIG_KEY = "CATALOG_CONFIG";
const SITE_URL = "https://tcgemach.co.uk";

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request);

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const action = url.searchParams.get("action") || "";

    try {
      if (request.method === "GET" && action === "availability") {
        const bookings = await getBookings(env);
        return json({
          bookings: bookings
            .filter(b => b.status !== "cancelled" && b.status !== "declined")
            .map(publicBooking),
        }, 200, cors);
      }

      if (request.method === "GET" && action === "ownerConfig") {
        return json({ owners: await getOwners(env) }, 200, cors);
      }

      if (request.method === "GET" && action === "catalogConfig") {
        return json({ catalog: await getCatalogConfig(env) }, 200, cors);
      }

      if (request.method === "GET" && action === "ping") {
        return json({
          ok: true,
          version: "2026-12-22-pickup-whatsapp",
          origin: request.headers.get("Origin") || "",
          hasSettings: !!env.SETTINGS,
          hasFromEmail: !!env.FROM_EMAIL,
          hasResendApiKey: !!env.RESEND_API_KEY,
          time: new Date().toISOString(),
        }, 200, cors);
      }

      if (request.method === "GET" && action === "runTodayReminders") {
        const result = await sendDailyReminders(env, todayISO(env));
        const retry = await retryQueuedEmails(env);
        return json({
          ok: true,
          date: result.date,
          customerEmails: result.customerEmails,
          adminEmails: result.adminEmails,
          emailErrorCount: result.emailErrors.length,
          retrySent: retry.retrySent,
          retryFailed: retry.retryFailed,
          retryRemaining: retry.retryRemaining,
        }, 200, cors);
      }

      if (request.method === "GET" && action === "list") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const bookings = await getBookings(env);
        const owners = await getOwners(env);
        return json({
          me: publicAdmin(admin),
          bookings: bookings.filter(b => bookingBelongsToAdmin(b, admin.email, owners)),
        }, 200, cors);
      }

      if (request.method === "GET" && action === "adminConfig") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);
        return json({
          me: publicAdmin(admin),
          admins: (await getAdmins(env)).map(publicAdmin),
          owners: await getOwners(env),
          catalog: await getCatalogConfig(env),
        }, 200, cors);
      }

      if (request.method !== "POST") return json({ error: "method" }, 405, cors);
      const body = await readRequestBody(request);

      if (action === "testEmail") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const to = String(body.to || admin.email || MAIN_ADMIN_EMAIL).trim();
        await sendEmail(
          env,
          to,
          "The Linen Collection email test",
          emailShell(
            "Email test",
            "Email test",
            '<p style="font-size:16px;margin:0">This is a test email from The Linen Collection Worker.</p>'
          )
        );
        return json({ ok: true, sentTo: to, from: env.FROM_EMAIL || "" }, 200, cors);
      }

      if (action === "create") {
        if (body.website) return json({ ok: true }, 200, cors);

        const b = normalizeBooking(body.booking);
        if (!b || !b.id || !b.email) return json({ error: "bad booking" }, 400, cors);
        delete b.approvedBy;

        await upsertBooking(env, b);

        const owners = await getOwners(env);
        const adminNames = await getAdminNames(env);
        const emailErrors = await sendNewRequestEmails(env, b, body.approveUrl);
        try {
          await sendEmail(env, b.email, "We received your tablecloth request", ackHtml(b, contactEmailsForBooking(b, owners), owners, adminNames), contactEmailsForBooking(b, owners));
        } catch (e) {
          emailErrors.push("customer confirmation: " + errorMessage(e));
          await queueEmailRetry(
            env,
            "customer-confirmation:" + b.id + ":" + normalizeEmail(b.email),
            b.email,
            "We received your tablecloth request",
            ackHtml(b, contactEmailsForBooking(b, owners), owners, adminNames),
            errorMessage(e),
            contactEmailsForBooking(b, owners)
          );
          console.error("customer confirmation email failed", e);
        }

        return json({ ok: true, saved: true, emailErrors }, 200, cors);
      }

      if (action === "update") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const b = normalizeBooking(body.booking);
        if (!b || !b.id) return json({ error: "bad booking" }, 400, cors);

        const owners = await getOwners(env);
        if (!body.adminCreate && !bookingBelongsToAdmin(b, admin.email, owners)) {
          return json({ error: "not your tablecloths" }, 403, cors);
        }

        const stored = (await getBookings(env)).find(x => x.id === b.id);
        const approvedBy = mergedApprovals(stored, b, owners);
        if (body.sendApproval) {
          const now = new Date().toISOString();
          if (body.adminCreate) {
            for (const email of contactEmailsForBooking(b, owners)) if (!approvedBy[email]) approvedBy[email] = now;
          } else {
            approvedBy[normalizeEmail(admin.email)] = approvedBy[normalizeEmail(admin.email)] || now;
          }
        }
        if (Object.keys(approvedBy).length) b.approvedBy = approvedBy;
        else delete b.approvedBy;

        await upsertBooking(env, b);

        if (body.sendApproval && b.email) {
          const contactEmails = contactEmailsForBooking(b, owners);
          const adminNames = await getAdminNames(env);
          const subject = bookingFullyApproved(b, owners)
            ? "Your tablecloth booking is approved"
            : "Part of your tablecloth booking is approved";
          await sendEmail(env, b.email, subject, approvalHtml(b, contactEmails, collectionAddressesForBooking(b, owners), owners, adminNames), contactEmails);
        }

        return json({ ok: true }, 200, cors);
      }

      if (action === "contactCustomer") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const bookings = await getBookings(env);
        const b = bookings.find(x => x.id === body.id);
        if (!b) return json({ error: "not found" }, 404, cors);
        if (!b.email) return json({ error: "this booking has no customer email" }, 400, cors);

        const owners = await getOwners(env);
        if (!bookingBelongsToAdmin(b, admin.email, owners)) {
          return json({ error: "not your tablecloths" }, 403, cors);
        }

        const message = String(body.message || "").trim();
        if (!message) return json({ error: "message is empty" }, 400, cors);
        const subject = String(body.subject || "").trim() || "About your tablecloth booking " + b.id;

        await sendEmail(env, b.email, subject, customerMessageHtml(b, message), admin.email);
        return json({ ok: true, sentTo: b.email }, 200, cors);
      }

      if (action === "bookingForChange") {
        const b = (await getBookings(env)).find(x => x.id === body.id);
        if (!b || !b.token || b.token !== String(body.token || "")) return json({ error: "not found" }, 404, cors);
        if (b.status === "cancelled" || b.status === "declined") return json({ error: "this booking is no longer active" }, 400, cors);
        return json({ booking: customerBookingView(b) }, 200, cors);
      }

      if (action === "requestChange") {
        const bookings = await getBookings(env);
        const b = bookings.find(x => x.id === body.id);
        if (!b || !b.token || b.token !== String(body.token || "")) return json({ error: "not found" }, 404, cors);
        if (b.status === "cancelled" || b.status === "declined") return json({ error: "this booking is no longer active" }, 400, cors);

        const change = cleanChangeRequest(body.change);
        if (!change) return json({ error: "please fill in the dates and at least one tablecloth" }, 400, cors);
        b.changeRequest = change;
        await upsertBooking(env, b);

        const owners = await getOwners(env);
        const emailErrors = [];
        const adminEmails = [...new Set([
          ...contactEmailsForBooking(b, owners),
          ...contactEmailsForBooking({ items: change.items }, owners),
        ])];
        for (const adminEmail of adminEmails) {
          try {
            await sendEmail(env, adminEmail, "Change request for booking " + b.id, changeRequestAdminHtml(b, change), b.email);
          } catch (e) {
            emailErrors.push(adminEmail + ": " + errorMessage(e));
          }
        }
        try {
          await sendEmail(env, b.email, "We received your change request", changeRequestCustomerHtml(b, change, contactEmailsForBooking(b, owners)), contactEmailsForBooking(b, owners));
        } catch (e) {
          emailErrors.push("customer: " + errorMessage(e));
        }
        return json({ ok: true, emailErrors }, 200, cors);
      }

      if (action === "cancel") {
        const bookings = await getBookings(env);
        const b = bookings.find(x => x.id === body.id);
        if (!b) return json({ error: "not found" }, 404, cors);

        const admin = await requireAdmin(request, env);
        if (!admin && b.token !== body.token) return json({ error: "unauthorized" }, 401, cors);

        if (admin) {
          const owners = await getOwners(env);
          if (!bookingBelongsToAdmin(b, admin.email, owners)) {
            return json({ error: "not your tablecloths" }, 403, cors);
          }
        }

        b.status = "cancelled";
        await upsertBooking(env, b);
        return json({ ok: true }, 200, cors);
      }

      if (action === "wipeall") {
        const admin = await requireAdmin(request, env);
        if (!admin || admin.role !== "super") return json({ error: "unauthorized" }, 401, cors);
        await saveBookings(env, []);
        return json({ ok: true }, 200, cors);
      }

      if (action === "resetPassword") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const password = String(body.password || "").trim();
        if (password.length < 8) return json({ error: "password too short" }, 400, cors);

        const targetEmail = admin.role === "super" && body.email ? normalizeEmail(body.email) : admin.email;
        await env.SETTINGS.put(passwordKey(targetEmail), password);
        return json({ ok: true }, 200, cors);
      }

      if (action === "saveOwners") {
        const admin = await requireAdmin(request, env);
        if (!admin || admin.role !== "super") return json({ error: "unauthorized" }, 401, cors);

        const owners = body.owners && typeof body.owners === "object" ? body.owners : {};
        const clean = {};
        for (const [clothId, email] of Object.entries(owners)) {
          if (clothId && email) clean[clothId] = normalizeEmail(email);
        }
        await env.SETTINGS.put("TABLECLOTH_OWNERS", JSON.stringify(clean));
        return json({ ok: true }, 200, cors);
      }

      if (action === "saveCatalogConfig") {
        const admin = await requireAdmin(request, env);
        if (!admin) return json({ error: "unauthorized" }, 401, cors);

        const catalog = cleanCatalogConfig(body.catalog || {});
        await env.SETTINGS.put(CATALOG_CONFIG_KEY, JSON.stringify(catalog));
        const owners = await getOwners(env);
        for (const item of catalog.customInventory || []) {
          if (item.id && item.owner) owners[item.id] = item.owner;
        }
        for (const [id, item] of Object.entries(catalog.details || {})) {
          if (id && item.owner) owners[id] = item.owner;
        }
        await env.SETTINGS.put("TABLECLOTH_OWNERS", JSON.stringify(normalizeOwnerMap(owners)));
        return json({ ok: true }, 200, cors);
      }

      if (action === "saveAdmins") {
        const admin = await requireAdmin(request, env);
        if (!admin || admin.role !== "super") return json({ error: "unauthorized" }, 401, cors);

        const incoming = Array.isArray(body.admins) ? body.admins : [];
        const admins = mergeAdmins(incoming.map(a => ({
          name: String(a.name || "").trim(),
          email: normalizeEmail(a.email),
          role: a.role === "super" ? "super" : "admin",
        })).filter(a => a.email));
        await env.SETTINGS.put("ADMINS", JSON.stringify(admins));
        return json({ ok: true }, 200, cors);
      }

      if (action === "runReminders") {
        const admin = await requireAdmin(request, env);
        if (!admin || admin.role !== "super") return json({ error: "unauthorized" }, 401, cors);
        const date = body.date || todayISO(env);
        const result = await sendDailyReminders(env, date);
        return json({ ok: true, ...result }, 200, cors);
      }

      if (action === "runEmailRetries") {
        const admin = await requireAdmin(request, env);
        if (!admin || admin.role !== "super") return json({ error: "unauthorized" }, 401, cors);
        const result = await retryQueuedEmails(env);
        return json({ ok: true, ...result }, 200, cors);
      }

      if (!action && body.email && body.id) {
        await sendEmail(env, body.email, "Your tablecloth booking is approved", approvalHtml(body, [MAIN_ADMIN_EMAIL], collectionAddressesForBooking(body, {}, MAIN_ADMIN_EMAIL)), MAIN_ADMIN_EMAIL);
        return json({ ok: true }, 200, cors);
      }

      return json({ error: "unknown action" }, 400, cors);
    } catch (e) {
      return json({ error: String(e && e.message ? e.message : e) }, 500, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([
      sendDailyReminders(env, todayISO(env)),
      retryQueuedEmails(env),
    ]));
  },
};

async function sendDailyReminders(env, dateISO) {
  const bookings = (await getBookings(env)).filter(b =>
    b.status === "approved" && b.status !== "cancelled" && b.status !== "declined"
  );
  const owners = await getOwners(env);
  const adminNames = await getAdminNames(env);
  const adminDigest = new Map();
  let customerEmails = 0;
  const emailErrors = [];

  for (const b of bookings) {
    const events = [];
    if (b.pickup === dateISO) events.push("pickup");
    if (b.ret === dateISO) events.push("return");
    if (!events.length) continue;

    const grouped = groupItemsByOwner(b.items || [], owners);
    for (const eventName of events) {
      for (const [adminEmail, items] of grouped.entries()) {
        if (!adminDigest.has(adminEmail)) adminDigest.set(adminEmail, []);
        adminDigest.get(adminEmail).push({ eventName, booking: b, items });
      }
    }

    const customerKey = "REMINDER_SENT:" + dateISO + ":customer:" + b.id + ":" + events.join("-");
    if (!(await env.SETTINGS.get(customerKey))) {
      try {
        await sendEmail(env, b.email, customerReminderSubject(events), customerReminderHtml(b, events, dateISO, contactEmailsForBooking(b, owners), collectionAddressesForBooking(b, owners), owners, adminNames), contactEmailsForBooking(b, owners));
        await env.SETTINGS.put(customerKey, "1", { expirationTtl: 60 * 60 * 24 * 45 });
        customerEmails++;
      } catch (e) {
        emailErrors.push("Customer reminder " + b.id + " to " + (b.email || "missing email") + ": " + errorMessage(e));
        await queueEmailRetry(
          env,
          "customer-reminder:" + customerKey,
          b.email,
          customerReminderSubject(events),
          customerReminderHtml(b, events, dateISO, contactEmailsForBooking(b, owners), collectionAddressesForBooking(b, owners), owners, adminNames),
          errorMessage(e),
          contactEmailsForBooking(b, owners)
        );
        await env.SETTINGS.put(customerKey, "queued", { expirationTtl: 60 * 60 * 24 * 45 });
      }
    }
  }

  let adminEmails = 0;
  for (const [adminEmail, entries] of adminDigest.entries()) {
    const key = "REMINDER_SENT:" + dateISO + ":admin:" + adminEmail;
    if (await env.SETTINGS.get(key)) continue;
    try {
      await sendEmail(env, adminEmail, "Today's Linen Collection pickups and returns", adminDigestHtml(entries, dateISO));
      await env.SETTINGS.put(key, "1", { expirationTtl: 60 * 60 * 24 * 45 });
      adminEmails++;
    } catch (e) {
      emailErrors.push("Admin reminder to " + adminEmail + ": " + errorMessage(e));
      await queueEmailRetry(
        env,
        "admin-reminder:" + key,
        adminEmail,
        "Today's Linen Collection pickups and returns",
        adminDigestHtml(entries, dateISO),
        errorMessage(e)
      );
      await env.SETTINGS.put(key, "queued", { expirationTtl: 60 * 60 * 24 * 45 });
    }
  }

  return { date: dateISO, customerEmails, adminEmails, emailErrors };
}

async function readRequestBody(request) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  try {
    if (type.includes("application/json")) return await request.json();
    if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
      const form = await request.formData();
      const payload = form.get("payload");
      if (payload) return JSON.parse(String(payload));
      const body = {};
      for (const [key, value] of form.entries()) body[key] = value;
      return body;
    }
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

async function sendNewRequestEmails(env, b, approveUrl) {
  const owners = await getOwners(env);
  const grouped = groupItemsByOwner(b.items || [], owners);
  const errors = [];

  for (const [adminEmail, items] of grouped.entries()) {
    const copy = { ...b, items };
    try {
      await sendEmail(env, adminEmail, "New tablecloth request - " + b.id, adminRequestHtml(copy, approveUrl), b.email);
    } catch (e) {
      errors.push(adminEmail + ": " + errorMessage(e));
      await queueEmailRetry(
        env,
        "new-request:" + b.id + ":" + adminEmail,
        adminEmail,
        "New tablecloth request - " + b.id,
        adminRequestHtml(copy, approveUrl),
        errorMessage(e),
        b.email
      );
      console.error("admin request email failed", adminEmail, e);
    }
  }

  return errors;
}

async function getEmailRetryQueue(env) {
  const raw = await env.SETTINGS.get(EMAIL_RETRY_QUEUE_KEY);
  if (!raw) return [];
  try {
    const queue = JSON.parse(raw);
    return Array.isArray(queue) ? queue : [];
  } catch {
    return [];
  }
}

async function saveEmailRetryQueue(env, queue) {
  await env.SETTINGS.put(EMAIL_RETRY_QUEUE_KEY, JSON.stringify(queue.slice(-100)));
}

async function queueEmailRetry(env, key, to, subject, html, reason, replyTo) {
  const queue = await getEmailRetryQueue(env);
  const now = new Date().toISOString();
  const existing = queue.find(item => item.key === key);
  if (existing) {
    existing.to = to;
    existing.subject = subject;
    existing.html = html;
    existing.replyTo = replyTo || null;
    existing.lastError = reason;
    existing.updated = now;
  } else {
    queue.push({
      key,
      to,
      subject,
      html,
      replyTo: replyTo || null,
      attempts: 0,
      created: now,
      updated: now,
      lastError: reason,
    });
  }
  await saveEmailRetryQueue(env, queue);
}

async function retryQueuedEmails(env) {
  const queue = await getEmailRetryQueue(env);
  const remaining = [];
  let sent = 0;
  let failed = 0;

  for (const item of queue) {
    try {
      await sendEmail(env, item.to, item.subject, item.html, item.replyTo);
      sent++;
    } catch (e) {
      failed++;
      item.attempts = Number(item.attempts || 0) + 1;
      item.updated = new Date().toISOString();
      item.lastError = errorMessage(e);
      if (item.attempts < 10) remaining.push(item);
    }
  }

  await saveEmailRetryQueue(env, remaining);
  return { retrySent: sent, retryFailed: failed, retryRemaining: remaining.length };
}

function ownerEmailForItem(item, owners, fallbackEmail) {
  const id = String(item && item.id || "").trim();
  const directOwner = id && owners && owners[id];
  const itemOwner = normalizeEmail((item && (item.ownerEmail || item.owner || item.adminEmail)) || "");
  return normalizeEmail(directOwner || itemOwner || fallbackEmail || MAIN_ADMIN_EMAIL);
}

function groupItemsByOwner(items, owners, fallbackEmail) {
  const grouped = new Map();
  for (const item of items || []) {
    const ownerEmail = ownerEmailForItem(item, owners, fallbackEmail);
    if (!grouped.has(ownerEmail)) grouped.set(ownerEmail, []);
    grouped.get(ownerEmail).push(item);
  }
  return grouped;
}

function contactEmailsForBooking(b, owners, fallbackEmail) {
  return [...groupItemsByOwner(b.items || [], owners, fallbackEmail).keys()];
}

function collectionAddressForEmail(email) {
  return normalizeEmail(email) === normalizeEmail(MIRI_ADMIN_EMAIL) ? "11 francklyn gardens" : "29 Broadfields avenue";
}

function collectionAddressesForBooking(b, owners, fallbackEmail) {
  const grouped = new Map();
  for (const item of b.items || []) {
    const ownerEmail = ownerEmailForItem(item, owners, fallbackEmail);
    if (!grouped.has(ownerEmail)) grouped.set(ownerEmail, []);
    grouped.get(ownerEmail).push(item);
  }
  const addresses = [];
  const seen = new Set();

  for (const [email, items] of grouped.entries()) {
    const cleanEmail = normalizeEmail(email);
    const address = collectionAddressForEmail(cleanEmail);
    const key = cleanEmail + "|" + address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    addresses.push({ email: cleanEmail, address, items });
  }

  if (!addresses.length) {
    addresses.push({ email: MAIN_ADMIN_EMAIL, address: collectionAddressForEmail(MAIN_ADMIN_EMAIL), items: [] });
  }

  return addresses;
}

function bookingBelongsToAdmin(b, adminEmail, owners) {
  const email = normalizeEmail(adminEmail);
  return (b.items || []).some(item => ownerEmailForItem(item, owners) === email);
}

function cleanApprovals(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [email, when] of Object.entries(value)) {
    const clean = normalizeEmail(email);
    if (clean && when) out[clean] = String(when);
  }
  return out;
}

// Each admin approves their own linens. Older bookings approved before this
// existed count as approved by everyone.
function mergedApprovals(stored, incoming, owners) {
  const out = {};
  if (stored) {
    if (stored.approvedBy && typeof stored.approvedBy === "object") {
      Object.assign(out, cleanApprovals(stored.approvedBy));
    } else if (stored.status === "approved") {
      const when = String(stored.approvedAt || new Date().toISOString());
      for (const email of contactEmailsForBooking(stored, owners)) out[email] = when;
    }
  }
  for (const [email, when] of Object.entries(cleanApprovals(incoming && incoming.approvedBy))) {
    if (!out[email]) out[email] = when;
  }
  return out;
}

function approvedForOwner(b, email) {
  if (b && b.approvedBy && typeof b.approvedBy === "object" && !Array.isArray(b.approvedBy)) {
    return !!cleanApprovals(b.approvedBy)[normalizeEmail(email)];
  }
  return !!b && b.status === "approved";
}

function ownerGroupsForBooking(b, owners) {
  return [...groupItemsByOwner(b.items || [], owners).entries()].map(([email, items]) => ({
    email,
    items,
    approved: approvedForOwner(b, email),
  }));
}

function bookingFullyApproved(b, owners) {
  return ownerGroupsForBooking(b, owners).every(g => g.approved);
}

async function getAdminNames(env) {
  const names = {};
  try {
    for (const a of await getAdmins(env)) {
      if (a && a.email) names[normalizeEmail(a.email)] = String(a.name || "").trim();
    }
  } catch {}
  return names;
}

function adminFirstName(email, names) {
  const clean = normalizeEmail(email);
  const full = (names && names[clean]) ||
    (clean === normalizeEmail(MIRI_ADMIN_EMAIL) ? "Miri Grossnass" : clean === normalizeEmail(MAIN_ADMIN_EMAIL) ? "Shifra Koppel" : clean);
  return String(full).split(/\s+/)[0] || full;
}

function joinNames(list) {
  if (list.length <= 1) return list.join("");
  return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
}

async function getBookings(env) {
  const raw = await env.SETTINGS.get("BOOKINGS");
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function saveBookings(env, bookings) {
  await env.SETTINGS.put("BOOKINGS", JSON.stringify(bookings));
}

async function upsertBooking(env, booking) {
  const bookings = await getBookings(env);
  const idx = bookings.findIndex(x => x.id === booking.id);
  if (idx >= 0) bookings[idx] = booking;
  else bookings.push(booking);
  await saveBookings(env, bookings);
}

async function getCatalogConfig(env) {
  const raw = await env.SETTINGS.get(CATALOG_CONFIG_KEY);
  if (!raw) return {};
  try {
    return cleanCatalogConfig(JSON.parse(raw));
  } catch {
    return {};
  }
}

function emptyCatalogConfig() {
  return {
    customInventory: [],
    details: {},
    photos: {},
    care: { all: "", items: {} },
  };
}

function cleanCatalogConfig(config) {
  config = config && typeof config === "object" ? config : {};
  return {
    customInventory: cleanCustomInventory(config.customInventory),
    details: cleanDetails(config.details),
    photos: cleanPhotos(config.photos),
    care: cleanCare(config.care),
  };
}

function cleanCustomInventory(list) {
  if (!Array.isArray(list)) return [];
  return list.map(item => {
    const id = String(item && item.id || "").trim();
    const name = String(item && item.name || "").trim();
    const size = String(item && item.size || "Tablecloth").trim() || "Tablecloth";
    const dim = String(item && item.dim || "").trim();
    const stock = Math.max(1, parseInt(item && item.stock, 10) || 1);
    const imgs = Array.isArray(item && item.imgs)
      ? item.imgs.map(x => String(x || "").trim()).filter(Boolean)
      : [];
    const owner = normalizeEmail(item && item.owner || "");
    if (!id || !name || !imgs.length) return null;
    return { id, name, size, dim, stock, imgs, custom: true, owner };
  }).filter(Boolean);
}

function cleanDetails(details) {
  const clean = {};
  if (!details || typeof details !== "object") return clean;
  for (const [id, item] of Object.entries(details)) {
    if (!id || !item || typeof item !== "object") continue;
    clean[id] = {
      name: String(item.name || "").trim(),
      size: String(item.size || "").trim(),
      dim: String(item.dim || "").trim(),
      stock: Math.max(1, parseInt(item.stock, 10) || 1),
      owner: normalizeEmail(item.owner || ""),
    };
  }
  return clean;
}

function cleanPhotos(photos) {
  const clean = {};
  if (!photos || typeof photos !== "object") return clean;
  for (const [id, list] of Object.entries(photos)) {
    if (!id || !Array.isArray(list)) continue;
    const imgs = list.map(x => String(x || "").trim()).filter(Boolean);
    if (imgs.length) clean[id] = imgs;
  }
  return clean;
}

function cleanCare(care) {
  const items = {};
  if (care && care.items && typeof care.items === "object") {
    for (const [id, text] of Object.entries(care.items)) {
      const cleanText = String(text || "").trim();
      if (id && cleanText) items[id] = cleanText;
    }
  }
  return { all: String(care && care.all || "").trim(), items };
}

async function getOwners(env) {
  const raw = await env.SETTINGS.get("TABLECLOTH_OWNERS");
  if (!raw) return { ...DEFAULT_OWNERS };
  try {
    const owners = JSON.parse(raw);
    return owners && typeof owners === "object" ? normalizeOwnerMap({ ...DEFAULT_OWNERS, ...owners }) : { ...DEFAULT_OWNERS };
  } catch {
    return { ...DEFAULT_OWNERS };
  }
}

function normalizeOwnerMap(owners) {
  const clean = {};
  for (const [clothId, email] of Object.entries(owners || {})) {
    if (clothId && email) clean[clothId] = normalizeEmail(email);
  }
  return clean;
}

async function getAdmins(env) {
  const raw = await env.SETTINGS.get("ADMINS");
  let stored = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      stored = Array.isArray(parsed) ? parsed : [];
    } catch {
      stored = [];
    }
  }
  return mergeAdmins(stored);
}

function mergeAdmins(stored) {
  const byEmail = new Map();
  for (const admin of DEFAULT_ADMINS.concat(stored || [])) {
    const email = normalizeEmail(admin.email);
    if (!email) continue;
    const existing = byEmail.get(email) || {};
    byEmail.set(email, {
      ...existing,
      ...admin,
      email,
      name: admin.name || existing.name || email,
      role: admin.role || existing.role || "admin",
    });
  }
  return [...byEmail.values()];
}

async function requireAdmin(request, env) {
  const token = request.headers.get("X-Admin-Token") || "";
  const requestedEmail = normalizeEmail(request.headers.get("X-Admin-Email") || MAIN_ADMIN_EMAIL);
  const admins = await getAdmins(env);
  const admin = admins.find(a => normalizeEmail(a.email) === requestedEmail) || admins.find(a => normalizeEmail(a.email) === MAIN_ADMIN_EMAIL);
  if (!admin) return null;

  const passwords = await getAdminPasswords(env, admin);
  if (!passwords.some(password => password && token === password)) return null;
  return { ...admin, email: normalizeEmail(admin.email) };
}

async function getAdminPasswords(env, admin) {
  const passwords = [];
  const saved = await env.SETTINGS.get(passwordKey(admin.email));
  if (saved) passwords.push(saved);
  if (admin.envPassword && env[admin.envPassword]) passwords.push(env[admin.envPassword]);
  if (normalizeEmail(admin.email) === normalizeEmail(MAIN_ADMIN_EMAIL) && env.ADMIN_TOKEN) passwords.push(env.ADMIN_TOKEN);
  return [...new Set(passwords.map(p => String(p || "").trim()).filter(Boolean))];
}

function passwordKey(email) {
  return "ADMIN_PASSWORD:" + normalizeEmail(email);
}

function replyToList(replyTo) {
  const list = Array.isArray(replyTo) ? replyTo : [replyTo];
  return [...new Set(list.map(x => String(x || "").trim()).filter(Boolean))];
}

async function sendEmail(env, to, subject, html, replyTo) {
  if (!to) throw new Error("Missing email recipient");
  if (!env.RESEND_API_KEY) throw new Error("Missing RESEND_API_KEY");
  if (!env.FROM_EMAIL) throw new Error("Missing FROM_EMAIL");

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [to],
      subject,
      html,
      ...(replyToList(replyTo).length ? { reply_to: replyToList(replyTo) } : {}),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error("Resend failed: " + text);
  }
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

function normalizeBooking(b) {
  if (!b || typeof b !== "object") return null;
  return {
    ...b,
    id: String(b.id || "").trim(),
    name: String(b.name || "").trim(),
    email: String(b.email || "").trim(),
    phone: String(b.phone || "").trim(),
    address: String(b.address || "").trim(),
    note: String(b.note || ""),
    customerNote: String(b.customerNote || ""),
    careInstructions: String(b.careInstructions || ""),
    careInstructionsList: Array.isArray(b.careInstructionsList) ? b.careInstructionsList : [],
    items: Array.isArray(b.items) ? b.items.map(it => ({
      id: String(it.id || "").trim(),
      name: String(it.name || "").trim(),
      qty: Number(it.qty || 0),
      ownerEmail: normalizeEmail(it.ownerEmail || it.owner || it.adminEmail || ""),
    })).filter(it => it.id || it.name) : [],
    start: String(b.start || b.pickup || "").trim(),
    pickup: String(b.pickup || b.start || "").trim(),
    ret: String(b.ret || b.start || b.pickup || "").trim(),
    status: String(b.status || "pending").trim(),
    token: String(b.token || "").trim(),
    created: String(b.created || new Date().toISOString()),
  };
}

function publicBooking(b) {
  return {
    id: b.id,
    name: b.name,
    items: b.items,
    start: b.start,
    pickup: b.pickup,
    ret: b.ret,
    status: b.status,
    approvedBy: b.approvedBy,
  };
}

function publicAdmin(a) {
  return { name: a.name, email: normalizeEmail(a.email), role: a.role || "admin" };
}

function todayISO(env) {
  const tz = env.TIMEZONE || "Europe/London";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = type => parts.find(p => p.type === type).value;
  return get("year") + "-" + get("month") + "-" + get("day");
}

function fmtDate(s) {
  if (!s) return "";
  const d = new Date(s + "T12:00:00Z");
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function customerReminderSubject(events) {
  if (events.includes("pickup") && events.includes("return")) return "Reminder: pickup and return today";
  if (events.includes("return")) return "Reminder: return your tablecloths today";
  return "Reminder: pickup today";
}

function eventLabel(eventName) {
  return eventName === "return" ? "Return due today" : "Pickup today";
}

function itemsHtml(items) {
  return (items || []).map(it =>
    '<tr><td style="padding:10px 0;border-bottom:1px solid #E5D9C4">' +
    esc(it.qty || 1) + " x " + esc(it.name) +
    "</td></tr>"
  ).join("");
}

function careHtml(b) {
  const rows = [];
  if (b.customerNote) rows.push("<p><b>Note:</b><br>" + nl2br(esc(b.customerNote)) + "</p>");
  if (b.careInstructions) rows.push("<p><b>Care instructions:</b><br>" + nl2br(esc(b.careInstructions)) + "</p>");
  const itemCare = Array.isArray(b.careInstructionsList)
    ? b.careInstructionsList.filter(x => normalizeCareName(x.name) !== "all tablecloths" && String(x.text || "").trim())
    : [];
  if (itemCare.length) {
    rows.push("<p><b>Item care:</b><br>" + itemCare.map(x =>
      esc(x.name || "Tablecloth") + ": " + esc(x.text || "")
    ).join("<br>") + "</p>");
  }
  return rows.join("");
}

function normalizeCareName(s) {
  return String(s || "").trim().toLowerCase();
}

function adminRequestHtml(b, approveUrl) {
  const customerEmail = String(b.email || "").trim();
  const contactButton = customerEmail
    ? '<a href="mailto:' + esc(customerEmail) + '?subject=' + encodeURIComponent("Your tablecloth request " + (b.id || "")) + '" style="' + secondaryButtonStyle() + '">Contact customer</a>'
    : "";
  const approveButton = approveUrl
    ? '<a href="' + esc(approveUrl) + '" style="' + buttonStyle() + ';margin:0 8px 8px 0">Approve</a>'
    : "";
  const button = approveButton || contactButton
    ? '<p style="margin:24px 0 6px">' + approveButton + contactButton + "</p>"
    : "";

  return emailShell(
    "New tablecloth request",
    "Request " + esc(b.id),
    '<p style="font-size:16px;margin:0 0 18px"><b>' + esc(b.name) + "</b><br>" +
    esc(b.phone) + "<br>" + esc(b.email) + "</p>" +
    infoBox(
      '<b>Address</b><br>' + esc(b.address || "") +
      '<br><br><b>Dates</b><br>' + esc(fmtDate(b.pickup || b.start)) + " to " + esc(fmtDate(b.ret || b.start)) +
      (b.note ? '<br><br><b>Customer note</b><br>' + nl2br(esc(b.note)) : "")
    ) +
    tableBlock(b.items) +
    button
  );
}

function customerMessageHtml(b, message) {
  return emailShell(
    "A message about your booking",
    "A message about your booking",
    '<p style="font-size:16px;margin:0 0 18px">Hi ' + esc(b.name) + ",</p>" +
    '<p style="font-size:16px;margin:0 0 18px;line-height:1.5">' + nl2br(esc(message)) + "</p>" +
    infoBox(
      "<b>Booking</b><br>" + esc(b.id) +
      "<br><br><b>Pickup</b><br>" + esc(fmtDate(b.pickup || b.start)) +
      "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret || b.start))
    ) +
    tableBlock(b.items) +
    '<p style="font-size:14px;color:#6B665B;margin:16px 0 0">You can reply directly to this email.</p>'
  );
}

function changeDetailsUrl(b) {
  if (!b || !b.id || !b.token) return "";
  return SITE_URL + "/?change=" + encodeURIComponent(b.id) + "&token=" + encodeURIComponent(b.token);
}

function changeDetailsButtonHtml(b) {
  const url = changeDetailsUrl(b);
  if (!url) return "";
  return '<div style="margin:18px 0 4px"><a href="' + esc(url) + '" style="' + secondaryButtonStyle() + '">Made a mistake? Click here to change details</a></div>';
}

function customerBookingView(b) {
  return {
    id: b.id,
    name: b.name,
    email: b.email,
    phone: b.phone,
    address: b.address,
    note: b.note,
    pickup: b.pickup || b.start,
    ret: b.ret || b.start,
    status: b.status,
    items: (b.items || []).map(it => ({ id: it.id, name: it.name, qty: it.qty })),
    changeRequest: b.changeRequest || null,
  };
}

function cleanChangeRequest(c) {
  if (!c || typeof c !== "object") return null;
  const text = (v, max) => String(v || "").trim().slice(0, max);
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  const pickup = text(c.pickup, 10), ret = text(c.ret, 10);
  if (!isDate(pickup) || !isDate(ret) || ret < pickup) return null;
  const items = (Array.isArray(c.items) ? c.items : []).slice(0, 40).map(it => ({
    id: text(it && it.id, 80),
    name: text(it && it.name, 120),
    qty: Math.max(1, Math.min(500, parseInt(it && it.qty, 10) || 1)),
  })).filter(it => it.id && it.name);
  if (!items.length) return null;
  return {
    name: text(c.name, 120),
    phone: text(c.phone, 40),
    email: text(c.email, 160),
    address: text(c.address, 300),
    pickup,
    ret,
    items,
    message: text(c.message, 2000),
    requestedAt: new Date().toISOString(),
  };
}

function changeRowsHtml(b, c) {
  const itemsText = list => (list || []).map(it => (it.qty || 1) + " x " + it.name).join(", ");
  const rows = [
    ["Name", b.name, c.name],
    ["Phone", b.phone, c.phone],
    ["Email", b.email, c.email],
    ["Address", b.address, c.address],
    ["Pickup", fmtDate(b.pickup || b.start), fmtDate(c.pickup)],
    ["Return by", fmtDate(b.ret || b.start), fmtDate(c.ret)],
    ["Tablecloths", itemsText(b.items), itemsText(c.items)],
  ];
  return '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">' +
    '<tr><td style="padding:6px 8px 6px 0;color:#80786B"></td><td style="padding:6px 8px;color:#80786B"><b>Was</b></td><td style="padding:6px 0;color:#80786B"><b>Change to</b></td></tr>' +
    rows.map(([label, was, now]) => {
      const changed = String(was || "") !== String(now || "");
      return '<tr><td style="padding:8px 8px 8px 0;border-top:1px solid #E5D9C4;vertical-align:top"><b>' + esc(label) + '</b></td>' +
        '<td style="padding:8px;border-top:1px solid #E5D9C4;vertical-align:top;color:#6B665B">' + esc(was || "") + '</td>' +
        '<td style="padding:8px 0;border-top:1px solid #E5D9C4;vertical-align:top' + (changed ? ';color:#1F4A45;font-weight:700' : '') + '">' + esc(now || "") + '</td></tr>';
    }).join("") +
    "</table>";
}

function changeRequestAdminHtml(b, c) {
  const reviewUrl = SITE_URL + "/?admin=1&booking=" + encodeURIComponent(b.id);
  return emailShell(
    "Change request",
    "Change request for " + esc(b.id),
    '<p style="font-size:16px;margin:0 0 12px"><b>' + esc(b.name) + "</b> has asked to change their booking. Changes are shown in bold.</p>" +
    changeRowsHtml(b, c) +
    (c.message ? infoBox("<b>Message from customer</b><br>" + nl2br(esc(c.message))) : "") +
    '<p style="margin:24px 0 6px"><a href="' + esc(reviewUrl) + '" style="' + buttonStyle() + '">Review change</a></p>'
  );
}

function changeRequestCustomerHtml(b, c, contactEmails) {
  return emailShell(
    "We received your change request",
    "Change request received",
    '<p style="font-size:16px;margin:0 0 18px">Hi ' + esc(c.name || b.name) + ", we have your change request for booking <b>" + esc(b.id) +
    "</b>. Your booking stays as it was until we approve the change, and we'll email you once we have.</p>" +
    changeRowsHtml(b, c) +
    contactButtonsHtml(contactEmails, "Question about change to booking " + b.id)
  );
}

function ackHtml(b, contactEmails, owners, names) {
  const groups = owners ? ownerGroupsForBooking(b, owners) : [];
  if (groups.length > 1) {
    const who = joinNames(groups.map(g => adminFirstName(g.email, names)));
    return emailShell(
      "We received your request",
      "Request received",
      '<p style="font-size:16px;margin:0 0 12px">Hi ' + esc(b.name) + ', we have your request <b>' + esc(b.id) + "</b>.</p>" +
      infoBox("<b>Your linens come from " + groups.length + " different people: " + esc(who) + ".</b><br>" +
        "Each of them will confirm their own linens and email you separately, so you may get more than one email. " +
        "You will also collect from (and return to) each of them at their own address.") +
      infoBox("<b>Pickup</b><br>" + esc(fmtDate(b.pickup)) + "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret))) +
      groups.map(g => adminSectionHtml(b, g, names, "request")).join("") +
      changeDetailsButtonHtml(b)
    );
  }
  return emailShell(
    "We received your request",
    "Request received",
    '<p style="font-size:16px;margin:0 0 18px">Hi ' + esc(b.name) + ', we have your request <b>' + esc(b.id) + "</b> and will confirm by email shortly.</p>" +
    tableBlock(b.items) +
    contactButtonsHtml(contactEmails, "Question about request " + b.id) +
    changeDetailsButtonHtml(b)
  );
}

function approvalHtml(b, contactEmails, collectionAddresses, owners, names) {
  const groups = owners ? ownerGroupsForBooking(b, owners) : [];
  if (groups.length > 1) {
    const done = groups.filter(g => g.approved);
    const waiting = groups.filter(g => !g.approved);
    const all = !waiting.length;
    const intro = all
      ? "all the linens in your reservation <b>" + esc(b.id) + "</b> are now confirmed."
      : "part of your reservation <b>" + esc(b.id) + "</b> is confirmed.";
    const summary = all
      ? "<b>Everything is confirmed.</b><br>Your linens come from " + groups.length + " different people, so you collect from (and return to) each of them at their own address. Details for each are below."
      : "&#9989; <b>Confirmed by " + esc(joinNames(done.map(g => adminFirstName(g.email, names)))) + "</b><br>" +
        "&#9203; <b>Still waiting for " + esc(joinNames(waiting.map(g => adminFirstName(g.email, names)))) + "</b> to confirm their linens. You will get a separate email when they do.";
    return emailShell(
      all ? "Your booking is approved" : "Part of your booking is approved",
      all ? "Your linens are confirmed" : "Part of your booking is confirmed",
      '<p style="font-size:16px;margin:0 0 12px">Hi ' + esc(b.name) + ", " + intro + "</p>" +
      infoBox(summary) +
      infoBox("<b>Pickup</b><br>" + esc(fmtDate(b.pickup)) + "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret))) +
      groups.map(g => adminSectionHtml(b, g, names, "approval")).join("") +
      careHtml(b) +
      changeDetailsButtonHtml(b)
    );
  }
  return emailShell(
    "Your booking is approved",
    "Your linens are confirmed",
    '<p style="font-size:16px;margin:0 0 18px">Hi ' + esc(b.name) + ', your reservation <b>' + esc(b.id) + "</b> is approved.</p>" +
    infoBox("<b>Pickup</b><br>" + esc(fmtDate(b.pickup)) + "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret))) +
    collectionAddressHtml(collectionAddresses, "Pickup / drop-off address") +
    arrangeTimeHtml(contactEmails, b.id, "pickup / drop-off") +
    suggestedDonationHtml(contactEmails, b.id) +
    tableBlock(b.items) +
    careHtml(b) +
    changeDetailsButtonHtml(b)
  );
}

function hasMiriContact(contactEmails) {
  return (contactEmails || []).some(email => normalizeEmail(email) === normalizeEmail(MIRI_ADMIN_EMAIL));
}

function suggestedDonationHtml(contactEmails, bookingId, buttonLabel) {
  if (hasMiriContact(contactEmails)) {
    return infoBox(
      "<b>Suggested donation</b><br>" +
      "Any amount is appreciated.<br><br>" +
      "<b>Bank details</b><br>" +
      "MR GEDALYA DAVID GROSSNASS<br>" +
      "Sort code: 04-00-75<br>" +
      "Account number: 42313333<br><br>" +
      "Please email once it has been paid."
    ) + contactButtonsHtml(contactEmails, "Donation paid for booking " + (bookingId || ""), buttonLabel);
  }

  return infoBox(
    "<b>Suggested donation</b><br>&pound;5<br><br>" +
    "<b>Bank details</b><br>" +
    "The Linen Collection<br>" +
    "Sort code: 04-00-06<br>" +
    "Account number: 67852631<br><br>" +
    "If the tablecloths are returned late you undertake to pay a late fee."
  );
}

function collectionAddressHtml(addresses, title) {
  if (!addresses || !addresses.length) return "";
  return infoBox(
    "<b>" + esc(title || "Pickup / drop-off address") + "</b><br>" +
    addresses.map(a =>
      esc(a.address) +
      (a.items && a.items.length
        ? '<br><span style="font-size:13px;color:#6B665B">' + a.items.map(it => esc(it.name)).join(", ") + "</span>"
        : "")
    ).join("<br><br>")
  );
}

function customerReminderHtml(b, events, dateISO, contactEmails, collectionAddresses, owners, names) {
  const eventCopy = events.map(eventLabel).join(" and ");
  const groups = owners ? ownerGroupsForBooking(b, owners) : [];
  if (groups.length > 1) {
    return emailShell(
      "Reminder",
      eventCopy,
      '<p style="font-size:16px;margin:0 0 12px">Hi ' + esc(b.name) + ", this is your reminder for today, " + esc(fmtDate(dateISO)) + ".</p>" +
      infoBox("<b>Your linens come from " + groups.length + " different people</b>, so please arrange a time with each of them. Details for each are below.") +
      infoBox("<b>Pickup</b><br>" + esc(fmtDate(b.pickup)) + "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret))) +
      groups.map(g => adminSectionHtml(b, g, names, "reminder", events)).join("") +
      careHtml(b)
    );
  }
  return emailShell(
    "Reminder",
    eventCopy,
    '<p style="font-size:16px;margin:0 0 18px">Hi ' + esc(b.name) + ", this is your reminder for today, " + esc(fmtDate(dateISO)) + ".</p>" +
    infoBox("<b>Pickup</b><br>" + esc(fmtDate(b.pickup)) + "<br><br><b>Return by</b><br>" + esc(fmtDate(b.ret))) +
    collectionAddressHtml(collectionAddresses, addressTitleForEvents(events)) +
    arrangeTimeHtml(contactEmails, b.id, arrangeLabelForEvents(events)) +
    (hasMiriContact(contactEmails) || events.includes("return") ? suggestedDonationHtml(contactEmails, b.id) : "") +
    tableBlock(b.items) +
    careHtml(b)
  );
}

// One box per admin in a booking that mixes linens from more than one admin.
function adminSectionHtml(b, group, names, mode, events) {
  const first = adminFirstName(group.email, names);
  const pending = mode !== "request" && !group.approved;
  const status = mode === "request"
    ? '<span style="color:#80786B">Waiting for ' + esc(first) + " to confirm</span>"
    : group.approved
      ? '<span style="color:#2E7D4F">&#9989; Confirmed</span>'
      : '<span style="color:#A27A2E">&#9203; Not confirmed yet</span>';
  let body = tableBlock(group.items);

  if (mode === "request") {
    body += '<p style="margin:8px 0 0">' + esc(first) + " will confirm these and email you.</p>" +
      contactButtonsHtml([group.email], "Question about request " + b.id, "Email " + first);
  } else if (pending) {
    body += '<p style="margin:8px 0 0">' + esc(first) + " hasn't confirmed these yet. You will get a separate email when they do. Please don't collect them until then.</p>" +
      contactButtonsHtml([group.email], "Question about booking " + b.id, "Email " + first);
  } else {
    const label = mode === "reminder" ? arrangeLabelForEvents(events) : "pickup / drop-off";
    const title = mode === "reminder" ? addressTitleForEvents(events) : "Pickup / drop-off address";
    const showDonation = mode !== "reminder" || hasMiriContact([group.email]) || (events || []).includes("return");
    body += infoBox("<b>" + esc(title) + "</b><br>" + esc(collectionAddressForEmail(group.email))) +
      (pickupPhoneFor(group.email)
        ? phoneArrangeHtml(pickupPhoneFor(group.email), label)
        : '<p style="font-size:15px;margin:12px 0 0"><b>Please email ' + esc(first) + " to arrange a time for " + esc(label) + ".</b></p>" +
          contactButtonsHtml([group.email], "Arrange " + label + " time for booking " + b.id, "Email " + first)) +
      (showDonation ? suggestedDonationHtml([group.email], b.id, "Email " + first) : "");
  }

  return '<div style="border:2px solid ' + (pending ? "#E5D9C4" : "#1F4A45") + ';border-radius:14px;padding:16px;margin:18px 0">' +
    '<div style="font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#A27A2E;font-weight:700">From ' + esc(first) + "</div>" +
    '<div style="font-size:15px;margin:4px 0 0">' + status + "</div>" +
    body +
    "</div>";
}

// Admins who want customers to phone on the day instead of emailing to arrange a time.
const PICKUP_PHONES = {
  [MAIN_ADMIN_EMAIL]: { wa: "447964005471", display: "+44 7964 005471" },
};

function pickupPhoneFor(email) {
  return PICKUP_PHONES[normalizeEmail(email)] || null;
}

function dayActionWords(label) {
  if (label === "pickup") return "pick up";
  if (label === "drop-off") return "drop off";
  return "pick up / drop off";
}

function phoneArrangeHtml(phone, label) {
  return '<p style="font-size:15px;margin:12px 0 0"><b>Please message or WhatsApp <a href="https://wa.me/' + esc(phone.wa) + '" style="color:#1F4A45">' +
    esc(phone.display) + "</a> on the day you would like to " + esc(dayActionWords(label)) + ".</b></p>";
}

function arrangeTimeHtml(contactEmails, bookingId, actionLabel) {
  const clean = [...new Set((contactEmails || []).map(normalizeEmail).filter(Boolean))];
  const phone = clean.length === 1 ? pickupPhoneFor(clean[0]) : (!clean.length ? pickupPhoneFor(MAIN_ADMIN_EMAIL) : null);
  if (phone) return '<div style="margin:18px 0 20px">' + phoneArrangeHtml(phone, actionLabel) + contactButtonsHtml(clean, "Question about booking " + bookingId) + "</div>";
  return '<div style="margin:18px 0 20px">' +
    '<p style="font-size:16px;margin:0 0 8px"><b>Please email to arrange a time for ' + esc(actionLabel) + '.</b></p>' +
    contactButtonsHtml(contactEmails, "Arrange " + actionLabel + " time for booking " + bookingId) +
    "</div>";
}

function arrangeLabelForEvents(events) {
  const list = events || [];
  if (list.includes("pickup") && list.includes("return")) return "pickup / drop-off";
  if (list.includes("return")) return "drop-off";
  return "pickup";
}

function addressTitleForEvents(events) {
  if ((events || []).includes("pickup") && (events || []).includes("return")) return "Pickup / drop-off address";
  if ((events || []).includes("return")) return "Drop-off address";
  return "Pickup address";
}

function adminDigestHtml(entries, dateISO) {
  const rows = entries.map(({ eventName, booking, items }) =>
    '<div style="border:1px solid #E5D9C4;border-radius:12px;padding:16px;margin:0 0 14px;background:#FFFCF6">' +
    '<div style="font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#A27A2E;font-weight:700">' + esc(eventLabel(eventName)) + "</div>" +
    '<h3 style="margin:6px 0 8px;font-size:20px;color:#1F4A45">' + esc(booking.name) + "</h3>" +
    '<p style="margin:0 0 12px;line-height:1.5">' +
    esc(booking.phone) + "<br>" + esc(booking.email) + "<br>" + esc(booking.address || "") +
    "</p>" +
    '<p style="margin:0 0 12px"><b>Pickup:</b> ' + esc(fmtDate(booking.pickup)) + "<br><b>Return:</b> " + esc(fmtDate(booking.ret)) + "</p>" +
    tableBlock(items) +
    (booking.note ? '<p style="margin:12px 0 0"><b>Customer note:</b><br>' + nl2br(esc(booking.note)) + "</p>" : "") +
    "</div>"
  ).join("");

  return emailShell(
    "Today's schedule",
    "Pickups and returns for " + esc(fmtDate(dateISO)),
    rows || "<p>No bookings today.</p>"
  );
}

function tableBlock(items) {
  return '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0">' +
    itemsHtml(items) +
    "</table>";
}

function infoBox(inner) {
  return '<div style="background:#F6F0E3;border:1px solid #E5D9C4;border-radius:12px;padding:16px;margin:16px 0;line-height:1.5">' + inner + "</div>";
}

function emailShell(preheader, title, body) {
  return '<div style="margin:0;padding:0;background:#F7F2E8">' +
    '<div style="display:none;max-height:0;overflow:hidden">' + esc(preheader) + "</div>" +
    '<div style="max-width:620px;margin:0 auto;padding:24px 14px;font-family:Arial,Helvetica,sans-serif;color:#26231F">' +
    '<div style="background:#1F4A45;color:#fff;border-radius:16px 16px 0 0;padding:24px">' +
    '<div style="font-size:13px;letter-spacing:.1em;text-transform:uppercase;opacity:.8">The Linen Collection</div>' +
    '<h1 style="margin:8px 0 0;font-size:28px;line-height:1.15">' + title + "</h1>" +
    "</div>" +
    '<div style="background:#fff;border:1px solid #E5D9C4;border-top:0;border-radius:0 0 16px 16px;padding:24px">' +
    body +
    '<p style="margin:24px 0 0;color:#80786B;font-size:14px">The Linen Collection</p>' +
    "</div></div></div>";
}

function contactButtonsHtml(emails, subject, label) {
  const clean = [...new Set((emails || []).map(normalizeEmail).filter(Boolean))];
  if (!clean.length) clean.push(MAIN_ADMIN_EMAIL);
  return '<div style="margin:22px 0 4px"><a href="mailto:' + esc(clean.join(",")) + '?subject=' + encodeURIComponent(subject || "Question about my booking") + '" style="' + secondaryButtonStyle() + '">' + esc(label || "Contact us") + '</a></div>';
}

function buttonStyle() {
  return "display:inline-block;background:#1F4A45;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:10px";
}

function secondaryButtonStyle() {
  return "display:inline-block;background:#F6F0E3;border:1px solid #D7C8AC;color:#1F4A45;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:10px;margin:0 8px 8px 0";
}

function json(o, s, c) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: { ...c, "Content-Type": "application/json" },
  });
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token, X-Admin-Email",
    "Access-Control-Max-Age": "86400",
  };
}

function normalizeEmail(s) {
  const email = String(s || "").trim().toLowerCase();
  return EMAIL_ALIASES[email] || email;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function nl2br(s) {
  return String(s || "").replace(/\n/g, "<br>");
}
