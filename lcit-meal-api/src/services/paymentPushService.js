const { createHash } = require("node:crypto");
const pool = require("../config/database");
const AppError = require("../ultis/AppError");

const channelId = "payment-reminders";
const tokenPattern = /^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{1,100}\]$/;
const digest = value => createHash("sha256").update(value).digest("hex");

function validateToken(pushToken) {
  if (typeof pushToken !== "string" || !tokenPattern.test(pushToken)) {
    throw new AppError("Thiết bị nhận thông báo không hợp lệ", 400);
  }
}

async function registerDevice(userId, sessionToken, pushToken) {
  validateToken(pushToken);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[user]] = await connection.query(
      "SELECT access_token FROM user WHERE id=? AND status='1' FOR UPDATE", [userId],
    );
    if (user?.access_token !== sessionToken) throw new AppError("Phiên đăng nhập không còn hiệu lực", 401);
    await connection.query(`
      INSERT INTO notification_push_device (push_token,user_id,session_hash)
      VALUES (?,?,?)
      ON DUPLICATE KEY UPDATE user_id=VALUES(user_id), session_hash=VALUES(session_hash), updated_at=NOW()
    `, [pushToken, userId, digest(sessionToken)]);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function unregisterDevice(userId, sessionToken, pushToken) {
  validateToken(pushToken);
  await pool.query(
    "DELETE FROM notification_push_device WHERE push_token=? AND user_id=? AND session_hash=?",
    [pushToken, userId, digest(sessionToken)],
  );
}

async function sendPaymentReminder(userId, notificationId, send = fetch) {
  const [devices] = await pool.query(`
    SELECT d.push_token, d.session_hash, u.access_token
    FROM notification_push_device d JOIN user u ON u.id=d.user_id
    WHERE d.user_id=? AND u.status='1' AND u.access_token IS NOT NULL
      AND EXISTS (SELECT 1 FROM notification_recipient nr JOIN notification n ON n.id=nr.notification_id
        WHERE nr.user_id=d.user_id AND nr.notification_id=? AND n.status <> '0')
    ORDER BY d.updated_at DESC
  `, [userId, notificationId]);
  const eligible = devices.filter(device => device.session_hash === digest(device.access_token)).slice(0, 100);
  if (!eligible.length) return;

  const authorization = process.env.EXPO_PUSH_ACCESS_TOKEN;
  const response = await send("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}),
    },
    body: JSON.stringify(eligible.map(device => ({
      to: device.push_token,
      title: "Nhắc thanh toán tiền ăn",
      body: "Bạn có khoản tiền ăn đến hạn. Chạm để xem chi tiết.",
      channelId,
      sound: "default",
      ttl: 86400,
      data: { type: "payment_reminder", notificationId },
    }))),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Expo Push HTTP ${response.status}`);
  const { data: tickets } = await response.json();
  if (!Array.isArray(tickets) || tickets.length !== eligible.length) throw new Error("Phản hồi Expo Push không hợp lệ");
  for (const [index, ticket] of tickets.entries()) {
    if (ticket.status === "ok") continue;
    if (ticket.details?.error === "DeviceNotRegistered") {
      await pool.query("DELETE FROM notification_push_device WHERE push_token=? AND user_id=? AND session_hash=?",
        [eligible[index].push_token, userId, eligible[index].session_hash]);
    } else {
      console.warn("[paymentPush] Expo từ chối một thông báo.");
    }
  }
}

module.exports = { registerDevice, unregisterDevice, sendPaymentReminder };
