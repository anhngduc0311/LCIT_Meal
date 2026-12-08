const cron = require("node-cron");

const PaymentRepository = require("../repos/PaymentRepository");
const NotificationRepository = require("../repos/NotificationRepository");
const SystemSettingRepository = require("../repos/SystemSettingRepository");
const { SETTING_KEY } = require("../constants/SystemSetting");
const { vietnamClock } = require("../ultis/monthlyBilling");
const { buildMealLedger } = require("../ultis/mealLedger");
const { sendPaymentReminder } = require("../services/paymentPushService");

const paymentRepository = new PaymentRepository();
const notificationRepository = new NotificationRepository();
const systemSettingRepository = new SystemSettingRepository();
const TIMEZONE = "Asia/Ho_Chi_Minh";
const TITLE = "Nhắc thanh toán tiền ăn";
const REMINDER_INTERVAL_DAYS = 7;
const currency = new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" });

async function runPaymentReminder(now = new Date()) {
  const enabled = await systemSettingRepository.getByKey(
    SETTING_KEY.PAYMENT_REMINDER_ENABLED,
  );
  if (!enabled || enabled.typedValue !== true) return { skipped: true };

  const dueDay = Number(
    (await systemSettingRepository.getByKey(SETTING_KEY.PAYMENT_DUE_DAY))?.typedValue ||
      10,
  );
  const { date: today } = vietnamClock(now);
  if (Number(today.slice(8)) < dueDay) return { skipped: true, reason: "before_due_day" };

  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - REMINDER_INTERVAL_DAYS + 1);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  const duePayments = (await paymentRepository.listUnpaid()).filter(payment => payment.paymentDate <= today);
  const userIds = new Set(duePayments.map(payment => payment.userId));
  for (const payment of duePayments) {
    if (payment.status === "unpaid" && payment.paymentDate < today) {
      await paymentRepository.markOverdue(payment.id);
    }
  }

  let sent = 0;
  for (const userId of userIds) {
    const notification = await notificationRepository.createPaymentReminderIfDue(userId, TITLE, cutoffDate, async connection => {
      const payments = await paymentRepository.listByUser(userId, connection);
      const open = payments.filter(payment =>
        !payment.isPaid && ["unpaid", "overdue"].includes(payment.status));
      const dueMonths = new Set(open.filter(payment => payment.paymentDate <= today)
        .map(payment => payment.paymentDate.slice(0, 7)));
      // A month with a submitted receipt or an invoice still in term is not yet actionable.
      for (const payment of open) {
        if (payment.billImg || payment.paymentDate > today) dueMonths.delete(payment.paymentDate.slice(0, 7));
      }
      if (dueMonths.size === 0) return null;

      const days = await paymentRepository.getMealLedgerDays(userId, now, connection);
      const ledger = buildMealLedger(days, payments, today.slice(0, 7));
      const balance = ledger.months.reduce((total, month) =>
        total + (dueMonths.has(month.month) ? month.unpaidAmount : 0), 0);
      return balance > 0 ? {
        content: `Bạn còn ${currency.format(balance)} tiền ăn đến hạn chưa thanh toán. Vui lòng xem chi tiết trong mục Thanh toán tiền ăn.`,
        url: "/my-payments",
      } : null;
    });
    if (notification) {
      sent += 1;
      try {
        await sendPaymentReminder(userId, notification.id);
      } catch (error) {
        console.warn("[paymentPush] Gửi thông báo đẩy thất bại:", error.message);
      }
    }
  }

  console.log(`[paymentReminder] Đã gửi ${sent} thông báo nhắc thanh toán.`);
  return { sent };
}

function start() {
  cron.schedule(
    "0 9 * * *",
    () => {
      return runPaymentReminder().catch((error) =>
        console.error("[paymentReminder] Lỗi:", error),
      );
    },
    { timezone: TIMEZONE, noOverlap: true, missedExecutionTolerance: 30000, suppressMissedWarning: true },
  );
  console.log(`[paymentReminder] Đã đăng ký lịch nhắc 09:00 (${TIMEZONE}).`);
}

module.exports = { start, runPaymentReminder };
