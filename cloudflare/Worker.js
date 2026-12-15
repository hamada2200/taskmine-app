
const DAILY_REWARD = 5;
const REFERRAL_REWARD = 5;
const MIN_TASK_REWARD = 5;
const MIN_CAMPAIGN_TARGET = 3;
const MINING_MP_PER_DAY = 10;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Telegram-Init-Data"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}

function error(message, status = 400) {
  return json({ success: false, error: message }, status);
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function transactionRef(prefix = "tx") {
  return `${prefix}_${crypto.randomUUID()}`;
}

async function verifyTelegram(request, env) {
  const initData =
    request.headers.get("X-Telegram-Init-Data") ||
    (request.headers.get("Authorization") || "").replace(/^tma\s+/i, "");

  if (!initData || !env.TELEGRAM_BOT_TOKEN) {
    throw new Error("بيانات اتصال Telegram غير مكتملة");
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");

  if (!receivedHash) throw new Error("بيانات Telegram غير صالحة");

  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();

  // اشتقاق مفتاح التحقق وفق توثيق Telegram Web Apps
  const botKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.TELEGRAM_BOT_TOKEN),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    botKey,
    encoder.encode("WebAppData")
  );

  const validationKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const hash = [...new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      validationKey,
      encoder.encode(dataCheckString)
    )
  )].map(x => x.toString(16).padStart(2, "0")).join("");

  if (hash !== receivedHash) {
    throw new Error("فشل التحقق من حساب Telegram");
  }

  const authDate = Number(params.get("auth_date") || 0);

  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    throw new Error("انتهت صلاحية جلسة Telegram. أعد فتح التطبيق");
  }

  const tg = JSON.parse(params.get("user") || "{}");
  if (!tg.id) throw new Error("لم يتم العثور على حساب Telegram");

  return { tg, params };
}

async function getUser(request, env) {
  const { tg } = await verifyTelegram(request, env);
  const telegramId = String(tg.id);
  const ownerId = String(env.OWNER_TELEGRAM_ID || "");
  const isOwner = ownerId !== "" && telegramId === ownerId;

  let user = await env.DB.prepare(
    "SELECT * FROM users WHERE telegram_id = ?"
  ).bind(telegramId).first();

  if (!user) {
    const referralCode = "TM" + telegramId.slice(-8);

    await env.DB.prepare(`
      INSERT INTO users
      (telegram_id, username, first_name, balance, role, status, referral_code)
      VALUES (?, ?, ?, 0, ?, 'active', ?)
    `).bind(
      telegramId,
      tg.username || null,
      tg.first_name || "",
      isOwner ? "owner" : "user",
      referralCode
    ).run();

    user = await env.DB.prepare(
      "SELECT * FROM users WHERE telegram_id = ?"
    ).bind(telegramId).first();
  }

  if (user.status !== "active") {
    throw new Error("الحساب غير نشط حالياً");
  }

  await env.DB.prepare(`
    UPDATE users
    SET username = ?, first_name = ?,
        role = CASE WHEN telegram_id = ? THEN 'owner' ELSE role END
    WHERE id = ?
  `).bind(
    tg.username || null,
    tg.first_name || "",
    ownerId,
    user.id
  ).run();

  user = await env.DB.prepare(
    "SELECT * FROM users WHERE id = ?"
  ).bind(user.id).first();

  // رصيد المالك التجريبي: مرة واحدة فقط
  if (isOwner) {
    const credit = await env.DB.prepare(`
      SELECT id FROM transactions
      WHERE user_id = ? AND reason = 'owner_initial_credit'
      LIMIT 1
    `).bind(user.id).first();

    if (!credit) {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE users SET balance = balance + 10000 WHERE id = ?"
        ).bind(user.id),

        env.DB.prepare(`
          INSERT INTO transactions
          (user_id, amount, type, reason, reference)
          VALUES (?, 10000, 'credit', 'owner_initial_credit', ?)
        `).bind(user.id, transactionRef("owner"))
      ]);
    }
  }

  return await env.DB.prepare(
    "SELECT * FROM users WHERE id = ?"
  ).bind(user.id).first();
}

function isAdmin(user) {
  return user.role === "admin" || user.role === "owner";
}

async function handle(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const db = env.DB;

  if (path === "/") {
    return json({ success: true, app: "TASK MINE", status: "running" });
  }

  const user = await getUser(request, env);

  // الحساب
  if (path === "/api/me" && method === "GET") {
    const mp = await db.prepare(`
      SELECT COALESCE(SUM(earned_amount), 0) AS total
      FROM mining_sessions WHERE user_id = ?
    `).bind(user.id).first();

    return json({
      success: true,
      user,
      mp_balance: Number(mp?.total || 0)
    });
  }

  // المهام
  if (path === "/api/tasks" && method === "GET") {
    const platform = url.searchParams.get("platform");

    let sql = `
      SELECT t.*, c.owner_id, c.title AS campaign_title
      FROM tasks t
      LEFT JOIN campaigns c ON c.id = t.campaign_id
      WHERE t.status = 'active'
    `;

    const args = [];

    if (platform) {
      sql += " AND t.platform = ?";
      args.push(platform);
    }

    sql += " ORDER BY t.created_at DESC";

    const result = await db.prepare(sql).bind(...args).all();

    return json({ success: true, tasks: result.results || [] });
  }

  // إرسال إثبات مهمة
  if (path === "/api/submissions" && method === "POST") {
    const data = await readBody(request);
    const taskId = Number(data.task_id);

    if (!Number.isInteger(taskId) || taskId < 1) {
      return error("رقم المهمة غير صحيح");
    }

    const task = await db.prepare(`
      SELECT t.*, c.owner_id
      FROM tasks t
      LEFT JOIN campaigns c ON c.id = t.campaign_id
      WHERE t.id = ? AND t.status = 'active'
    `).bind(taskId).first();

    if (!task) return error("المهمة غير متاحة", 404);

    if (task.owner_id && Number(task.owner_id) === Number(user.id)) {
      return error("لا يمكنك تنفيذ حملتك الخاصة");
    }

    const existing = await db.prepare(`
      SELECT id FROM task_submissions
      WHERE task_id = ? AND user_id = ?
    `).bind(taskId, user.id).first();

    if (existing) return error("لقد أرسلت هذه المهمة سابقاً");

    await db.prepare(`
      INSERT INTO task_submissions
      (task_id, user_id, proof_text, proof_url, status)
      VALUES (?, ?, ?, ?, 'pending')
    `).bind(
      taskId,
      user.id,
      data.proof_text || null,
      data.proof_url || null
    ).run();

    return json({ success: true, message: "تم إرسال المهمة للمراجعة" });
  }

  if (path === "/api/submissions" && method === "GET") {
    const result = await db.prepare(`
      SELECT s.*, t.title AS task_title, t.reward
      FROM task_submissions s
      JOIN tasks t ON t.id = s.task_id
      WHERE s.user_id = ?
      ORDER BY s.submitted_at DESC
    `).bind(user.id).all();

    return json({ success: true, submissions: result.results || [] });
  }

  // التعدين
  if (path === "/api/mining" && method === "GET") {
    const balance = await db.prepare(`
      SELECT COALESCE(SUM(earned_amount), 0) AS total
      FROM mining_sessions WHERE user_id = ?
    `).bind(user.id).first();

    const session = await db.prepare(`
      SELECT * FROM mining_sessions
      WHERE user_id = ? AND status = 'active'
      ORDER BY id DESC LIMIT 1
    `).bind(user.id).first();

    return json({
      success: true,
      mp_balance: Number(balance?.total || 0),
      session: session || null
    });
  }

  if (path === "/api/mining" && method === "POST") {
    const data = await readBody(request);

    if (data.action === "start") {
      const active = await db.prepare(`
        SELECT id FROM mining_sessions
        WHERE user_id = ? AND status = 'active'
      `).bind(user.id).first();

      if (active) return error("التعدين يعمل بالفعل");

      await db.prepare(`
        INSERT INTO mining_sessions (user_id, status, earned_amount)
        VALUES (?, 'active', 0)
      `).bind(user.id).run();

      return json({ success: true, message: "بدأ التعدين" });
    }

    if (data.action === "claim") {
      const session = await db.prepare(`
        SELECT * FROM mining_sessions
        WHERE user_id = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1
      `).bind(user.id).first();

      if (!session) return error("لا توجد جلسة تعدين نشطة");

      const started = new Date(
        session.started_at.replace(" ", "T") + "Z"
      ).getTime();

      const elapsed = Math.max(0, (Date.now() - started) / 1000);
      const earned = Math.floor(elapsed / 86400 * MINING_MP_PER_DAY);

      if (earned < 1) return error("لم تجمع MP كافية بعد");

      await db.prepare(`
        UPDATE mining_sessions
        SET ended_at = CURRENT_TIMESTAMP,
            earned_amount = ?,
            status = 'completed'
        WHERE id = ? AND user_id = ? AND status = 'active'
      `).bind(earned, session.id, user.id).run();

      return json({
        success: true,
        earned_mp: earned,
        message: "تم استلام قوة التعدين MP"
      });
    }

    return error("طلب التعدين غير معروف");
  }

  if (path === "/api/mining/upgrades" && method === "GET") {
    return json({
      success: true,
      upgrades: [],
      message: "نظام الترقيات لم يُفعّل بعد"
    });
  }

  if (path === "/api/mining/upgrade" && method === "POST") {
    return error("نظام الترقيات لم يُفعّل بعد");
  }

  // المكافأة اليومية: كل 24 ساعة
  if (path === "/api/daily" && method === "GET") {
    const last = user.last_daily_claim_at;
    const canClaim = !last ||
      new Date(last.replace(" ", "T") + "Z").getTime() <=
      Date.now() - 86400000;

    return json({
      success: true,
      reward: DAILY_REWARD,
      claimed_today: !canClaim,
      can_claim: canClaim,
      next_claim_at: last
        ? new Date(
            new Date(last.replace(" ", "T") + "Z").getTime() + 86400000
          ).toISOString()
        : null
    });
  }

  if (path === "/api/daily" && method === "POST") {
    const data = await readBody(request);
    if (data.action !== "claim") return error("طلب غير معروف");

    const claim = await db.prepare(`
      SELECT id FROM daily_claims
      WHERE user_id = ? AND claim_date = date('now')
    `).bind(user.id).first();

    if (claim) return error("استلمت مكافأة اليوم بالفعل");

    const last = user.last_daily_claim_at;
    if (last) {
      const lastTime = new Date(last.replace(" ", "T") + "Z").getTime();
      if (Date.now() - lastTime < 86400000) {
        return error("يجب الانتظار 24 ساعة بين المكافآت");
      }
    }

    await db.batch([
      db.prepare(`
        INSERT INTO daily_claims (user_id, reward, claim_date)
        VALUES (?, ?, date('now'))
      `).bind(user.id, DAILY_REWARD),

      db.prepare(`
        UPDATE users
        SET balance = balance + ?,
            last_daily_claim_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(DAILY_REWARD, user.id),

      db.prepare(`
        INSERT INTO transactions
        (user_id, amount, type, reason, reference)
        VALUES (?, ?, 'credit', 'daily_reward', ?)
      `).bind(user.id, DAILY_REWARD, transactionRef("daily"))
    ]);

    return json({
      success: true,
      reward: DAILY_REWARD,
      message: "تم استلام المكافأة اليومية"
    });
  }

  // الإحالات
  if (path === "/api/referrals" && method === "GET") {
    const stats = await db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(reward), 0) AS rewards
      FROM referrals
      WHERE referrer_id = ? AND status = 'paid'
    `).bind(user.id).first();

    return json({
      success: true,
      referral_code: user.referral_code,
      total_referrals: Number(stats?.total || 0),
      total_rewards: Number(stats?.rewards || 0)
    });
  }

  // الحملات
  if (path === "/api/campaigns" && method === "GET") {
    const result = await db.prepare(`
      SELECT c.*, u.username AS owner_username
      FROM campaigns c
      JOIN users u ON u.id = c.owner_id
      WHERE c.status = 'active'
      ORDER BY c.created_at DESC
    `).all();

    return json({ success: true, campaigns: result.results || [] });
  }

  if (path === "/api/campaigns" && method === "POST") {
    const data = await readBody(request);
    const reward = Number(data.reward);
    const target = Number(data.target);
    const budget = reward * target;

    if (!data.title || !data.platform || !data.task_type || !data.url) {
      return error("يرجى إكمال بيانات الحملة");
    }

    if (!Number.isInteger(reward) || reward < MIN_TASK_REWARD) {
      return error("الحد الأدنى للمكافأة هو 5 TM");
    }

    if (!Number.isInteger(target) || target < MIN_CAMPAIGN_TARGET) {
      return error("الحد الأدنى للمشاركين هو 3");
    }

    if (Number(user.balance) < budget) {
      return error("رصيد TM غير كافٍ");
    }

    const campaign = await db.prepare(`
      INSERT INTO campaigns
      (owner_id, title, description, platform, campaign_type,
       target_url, reward, budget, spent, target_count,
       completed_count, status)
      VALUES (?, ?, ?, ?, 'standard', ?, ?, ?, 0, ?, 0, 'active')
    `).bind(
      user.id,
      data.title,
      data.description || null,
      data.platform,
      data.url,
      reward,
      budget,
      target
    ).run();

    const campaignId = campaign.meta.last_row_id;

    await db.batch([
      db.prepare(`
        INSERT INTO tasks
        (campaign_id, title, description, platform, task_type,
         target_url, reward, verification_method, proof_required, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 1, 'active')
      `).bind(
        campaignId,
        data.title,
        data.description || null,
        data.platform,
        data.task_type,
        data.url,
        reward
      ),

      db.prepare(
        "UPDATE users SET balance = balance - ? WHERE id = ?"
      ).bind(budget, user.id),

      db.prepare(`
        INSERT INTO transactions
        (user_id, amount, type, reason, reference)
        VALUES (?, ?, 'debit', 'campaign_creation', ?)
      `).bind(user.id, budget, transactionRef("campaign"))
    ]);

    return json({
      success: true,
      campaign_id: campaignId,
      total_cost: budget
    });
  }

  // الانضمام إلى حملة
  const joinMatch = path.match(/^\/api\/campaigns\/(\d+)\/join$/);

  if (joinMatch && method === "POST") {
    const campaignId = Number(joinMatch[1]);

    const task = await db.prepare(`
      SELECT t.*, c.owner_id, c.status AS campaign_status
      FROM tasks t
      JOIN campaigns c ON c.id = t.campaign_id
      WHERE c.id = ? AND t.status = 'active' AND c.status = 'active'
    `).bind(campaignId).first();

    if (!task) return error("الحملة غير متاحة", 404);
    if (Number(task.owner_id) === Number(user.id)) {
      return error("لا يمكنك تنفيذ حملتك الخاصة");
    }

    const existing = await db.prepare(`
      SELECT id FROM task_submissions
      WHERE task_id = ? AND user_id = ?
    `).bind(task.id, user.id).first();

    if (existing) return error("لقد شاركت في هذه المهمة سابقاً");

    await db.prepare(`
      INSERT INTO task_submissions (task_id, user_id, status)
      VALUES (?, ?, 'pending')
    `).bind(task.id, user.id).run();

    return json({ success: true, message: "تم تسجيل طلب المشاركة" });
  }

  // سجل المعاملات
  if (path === "/api/transactions" && method === "GET") {
    const result = await db.prepare(`
      SELECT * FROM transactions
      WHERE user_id = ?
      ORDER BY created_at DESC LIMIT 100
    `).bind(user.id).all();

    return json({ success: true, transactions: result.results || [] });
  }

  // ربط المنصات
  if (path === "/api/connections" && method === "GET") {
    const result = await db.prepare(`
      SELECT * FROM platform_accounts WHERE user_id = ?
    `).bind(user.id).all();

    return json({ success: true, connections: result.results || [] });
  }

  if (path === "/api/connections" && method === "POST") {
    const data = await readBody(request);
    const allowed = ["twitter", "facebook", "youtube", "tiktok"];

    if (!allowed.includes(data.platform)) {
      return error("المنصة غير مدعومة");
    }

    await db.prepare(`
      INSERT INTO platform_accounts (user_id, platform, verified)
      VALUES (?, ?, 0)
      ON CONFLICT(user_id, platform)
      DO UPDATE SET verified = 0
    `).bind(user.id, data.platform).run();

    return json({
      success: true,
      message: "تم تسجيل المنصة، والتحقق الفعلي لم يكتمل بعد"
    });
  }

  // لوحة الإدارة
  if (path === "/api/admin" || path.startsWith("/api/admin/")) {
    if (!isAdmin(user)) return error("غير مصرح لك", 403);

    if (path === "/api/admin" && method === "GET") {
      const [tasks, campaigns, submissions, users] = await Promise.all([
        db.prepare("SELECT * FROM tasks ORDER BY id DESC").all(),
        db.prepare("SELECT * FROM campaigns ORDER BY id DESC").all(),
        db.prepare(`
          SELECT s.*, t.title AS task_title, t.reward,
                 u.username, u.first_name
          FROM task_submissions s
          JOIN tasks t ON t.id = s.task_id
          JOIN users u ON u.id = s.user_id
          ORDER BY s.submitted_at DESC
        `).all(),
        db.prepare(`
          SELECT id, telegram_id, username, first_name,
                 balance, role, status, created_at
          FROM users ORDER BY id DESC LIMIT 200
        `).all()
      ]);

      return json({
        success: true,
        tasks: tasks.results || [],
        campaigns: campaigns.results || [],
        submissions: submissions.results || [],
        users: users.results || []
      });
    }

    const reviewMatch = path.match(/^\/api\/admin\/submissions\/(\d+)$/);

    if (reviewMatch && method === "POST") {
      const submissionId = Number(reviewMatch[1]);
      const data = await readBody(request);

      if (!["approved", "rejected"].includes(data.decision)) {
        return error("قرار المراجعة غير صحيح");
      }

      const submission = await db.prepare(`
        SELECT s.*, t.reward, t.campaign_id
        FROM task_submissions s
        JOIN tasks t ON t.id = s.task_id
        WHERE s.id = ?
      `).bind(submissionId).first();

      if (!submission || submission.status !== "pending") {
        return error("طلب المراجعة غير موجود أو تمت مراجعته");
      }

      if (data.decision === "approved") {
        const commands = [
          db.prepare(`
            UPDATE task_submissions
            SET status = 'approved', reviewed_by = ?,
                reviewed_at = CURRENT_TIMESTAMP, review_note = ?
            WHERE id = ? AND status = 'pending'
          `).bind(user.id, data.note || null, submissionId),

          db.prepare(
            "UPDATE users SET balance = balance + ? WHERE id = ?"
          ).bind(submission.reward, submission.user_id),

          db.prepare(`
            INSERT INTO transactions
            (user_id, amount, type, reason, reference)
            VALUES (?, ?, 'credit', 'task_reward', ?)
          `).bind(
            submission.user_id,
            submission.reward,
            transactionRef("task")
          )
        ];

        if (submission.campaign_id) {
          commands.push(db.prepare(`
            UPDATE campaigns
            SET spent = spent + ?,
                completed_count = completed_count + 1,
                status = CASE
                  WHEN completed_count + 1 >= target_count
                  THEN 'completed' ELSE status END
            WHERE id = ?
          `).bind(submission.reward, submission.campaign_id));
        }

        await db.batch(commands);
      } else {
        await db.prepare(`
          UPDATE task_submissions
          SET status = 'rejected', reviewed_by = ?,
              reviewed_at = CURRENT_TIMESTAMP, review_note = ?
          WHERE id = ? AND status = 'pending'
        `).bind(user.id, data.note || null, submissionId).run();
      }

      return json({ success: true, message: "تم حفظ قرار المراجعة" });
    }

    const deleteTask = path.match(/^\/api\/admin\/tasks\/(\d+)$/);
    const deleteCampaign = path.match(/^\/api\/admin\/campaigns\/(\d+)$/);

    if ((deleteTask || deleteCampaign) && method === "DELETE") {
      if (deleteTask) {
        await db.prepare(
          "UPDATE tasks SET status = 'deleted' WHERE id = ?"
        ).bind(Number(deleteTask[1])).run();
      } else {
        await db.batch([
          db.prepare(
            "UPDATE campaigns SET status = 'cancelled' WHERE id = ?"
          ).bind(Number(deleteCampaign[1])),

          db.prepare(
            "UPDATE tasks SET status = 'paused' WHERE campaign_id = ?"
          ).bind(Number(deleteCampaign[1]))
        ]);
      }

      return json({ success: true, message: "تم تنفيذ الطلب" });
    }

    return error("مسار الإدارة غير معروف", 404);
  }

  return error("المسار غير موجود", 404);
}

export default {
  async fetch(request, env) {
    try {
      if (!env.DB) return error("قاعدة البيانات DB غير مربوطة", 500);
      if (!env.OWNER_TELEGRAM_ID) {
        return error("متغير OWNER_TELEGRAM_ID غير مضبوط", 500);
      }

      return await handle(request, env);
    } catch (err) {
      return error(err.message || "حدث خطأ في الخادم", 500);
    }
  }
};
