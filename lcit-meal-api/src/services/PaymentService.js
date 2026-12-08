const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("node:crypto");
const PAYMENT_STATUS = require("../constants/Payment");
const { SETTING_KEY } = require("../constants/SystemSetting");
const LOG_ACTION = require("../constants/LogAction");
const AppError = require("../ultis/AppError");
const { buildMealLedger } = require('../ultis/mealLedger');

const ALLOWED_PROOF_MIME_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const PROOF_IMAGE_SIGNATURES = {
  png: buffer => buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  jpg: buffer => buffer.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
  webp: buffer => buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP",
};

class PaymentService {
  constructor(paymentRepository, notificationService, auditLogService, systemSettingRepository) {
    this.paymentRepository = paymentRepository;
    this.notificationService = notificationService;
    this.auditLogService = auditLogService;
    this.systemSettingRepository = systemSettingRepository;
  }

  async list() {
    await this.syncMonthlyPayments();
    return this.paymentRepository.list();
  }

  async monthlyBoard(month) {
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number(month.slice(0, 4)) < 2000) throw new AppError('Tháng không hợp lệ', 400);
    const [year, number] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
    const MealRepository = require('../repos/MealRepository');
    const RegistrationRepository = require('../repos/MealRegistrationRepository');
    const UserRepository = require('../repos/UserRepository');
    const mealRepository = new MealRepository();
    const [users, registrations, meals, guests, payments, settings] = await Promise.all([
      new UserRepository().list(), new RegistrationRepository().filter(null, null, null, from, to),
      mealRepository.filter(from, to), mealRepository.filterGuestCounts(from, to),
      this.filter(null, null, from, to), this.paymentRepository.collectionPrices(),
    ]);
    return { users: users.map(u => ({ id: u.id, fullName: u.fullName, username: u.username, facilityId: u.facilityId })),
      registrations: registrations.map(r => ({ userId: r.userId, mealDate: r.mealDate, guestCount: r.guestCount, status: r.status })),
      meals, guests, payments, settings };
  }

  async get(id) {
    const payment = await this.paymentRepository.get(id);

    if (!payment) {
      throw new AppError("Khoản thanh toán không tồn tại", 404);
    }

    return payment;
  }

  async listByUser(userId) {
    await this.syncMonthlyPayments(userId);
    return this.paymentRepository.listByUser(userId);
  }

  async getMealLedger(userId) {
    await this.syncMonthlyPayments(userId);
    const [days, payments] = await Promise.all([
      this.paymentRepository.getMealLedgerDays(userId),
      this.paymentRepository.listByUser(userId),
    ]);
    const currentMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    return buildMealLedger(days, payments, currentMonth);
  }

  async filter(userId, status, fromDate, toDate) {
    await this.syncMonthlyPayments(userId);
    return this.paymentRepository.filter(userId, status, fromDate, toDate);
  }

  async syncMonthlyPayments(userId, now = new Date()) {
    const { date, time } = require('../ultis/monthlyBilling').vietnamClock(now);
    return this.paymentRepository.generateMonthlyPayments(date, time, userId);
  }

  // Tạo hóa đơn thanh toán cho 1 nhân viên (thường do quản lý/admin lập cuối kỳ)
  async create(data, actor = {}) {
    this.validateCreateData(data);

    const payment = await this.paymentRepository.create({
      userId: data.userId,
      paymentDate: data.paymentDate,
      amount: data.amount,
      status: data.status || PAYMENT_STATUS.UNPAID,
    });

    await this.logAction(
      LOG_ACTION.ACTION_CREATE,
      actor,
      `payment:${payment.id}`,
      "Tạo khoản thanh toán",
      null,
      payment,
    );

    await this.notificationService.notifyUser(
      {
        title: "Hóa đơn thanh toán mới",
        content: `Bạn có một khoản thanh toán ${Number(data.amount).toLocaleString("vi-VN")}đ cho kỳ ${data.paymentDate}.`,
        url: `/payment/view?id=${payment.id}`,
        createdBy: actor.actorId || null,
      },
      data.userId,
    );

    return payment;
  }

  validateCreateData(data) {
    if (!data.userId) {
      throw new AppError("userId là bắt buộc", 400);
    }

    if (!data.paymentDate) {
      throw new AppError("paymentDate là bắt buộc", 400);
    }

    this.validateAmount(data.amount, 'amount');
  }

  validateAmount(value, field) {
    if ((typeof value !== 'number' && typeof value !== 'string') ||
        String(value).trim() === '' || !Number.isFinite(Number(value)) || Number(value) < 0) {
      throw new AppError(`${field} phải là số không âm hợp lệ`, 400);
    }
  }

  async update(id, data, actor = {}) {
    const payment = await this.get(id);
    if (data.amount !== undefined) this.validateAmount(data.amount, 'amount');

    const updated = await this.paymentRepository.update(id, {
      paymentDate: data.paymentDate || payment.paymentDate,
      amount: data.amount !== undefined ? data.amount : payment.amount,
      status: data.status || payment.status,
    });

    await this.logAction(
      LOG_ACTION.ACTION_UPDATE,
      actor,
      `payment:${id}`,
      "Cập nhật khoản thanh toán",
      payment,
      updated,
    );

    return updated;
  }

  // Người dùng gửi ảnh xác nhận đã chuyển khoản cho hóa đơn của chính mình
  async submitProof(id, userId, file, actor = {}) {
    const payment = await this.get(id);

    if (Number(payment.userId) !== Number(userId)) {
      throw new AppError("Bạn không có quyền gửi ảnh chuyển khoản cho hóa đơn này", 403);
    }

    if (payment.isPaid || payment.status === PAYMENT_STATUS.PAID) {
      throw new AppError("Khoản thanh toán này đã được xác nhận trước đó", 409);
    }

    const extension = file && ALLOWED_PROOF_MIME_TYPES[file.mimetype];
    if (!extension || !Buffer.isBuffer(file.buffer) || !PROOF_IMAGE_SIGNATURES[extension](file.buffer)) {
      throw new AppError("Vui lòng chọn ảnh chuyển khoản hợp lệ (PNG, JPG, WEBP)", 400);
    }

    const setting = await this.systemSettingRepository.getByKey(SETTING_KEY.PAYMENT_AUTO_CONFIRM_PROOF);
    const autoConfirm = setting?.typedValue === true;
    const uploadDir = path.join(__dirname, "../../public/uploads/payment-proofs");
    await fs.mkdir(uploadDir, { recursive: true });
    const filename = `payment-${payment.id}-${randomUUID()}.${extension}`;
    const filePath = path.join(uploadDir, filename);
    await fs.writeFile(filePath, file.buffer, { flag: "wx" });

    const billImg = `/uploads/payment-proofs/${filename}`;
    const saved = await this.paymentRepository.saveProof(id, userId, billImg, autoConfirm);
    if (!saved) {
      await fs.rm(filePath, { force: true }).catch(error => console.error("Không thể dọn ảnh chuyển khoản:", error.message));
      throw new AppError("Khoản thanh toán đã được xác nhận hoặc không còn tồn tại", 409);
    }
    const updated = await this.get(id);

    await this.logAction(
      autoConfirm ? LOG_ACTION.ACTION_MARK_PAID : LOG_ACTION.ACTION_UPDATE,
      actor,
      `payment:${id}`,
      autoConfirm ? "Tự xác nhận thanh toán khi người dùng gửi ảnh chuyển khoản" : "Người dùng gửi ảnh xác nhận chuyển khoản",
      payment,
      updated,
    );

    return updated;
  }

  // Xác nhận nhân viên đã thanh toán (kèm ảnh hóa đơn/số tiền thực trả)
  async markPaid(id, data, actor = {}) {
    const payment = await this.get(id);

    if (payment.isPaid || payment.status === PAYMENT_STATUS.PAID) {
      throw new AppError("Khoản thanh toán này đã được xác nhận trước đó", 409);
    }

    const paidAmount =
      data.paidAmount !== undefined ? data.paidAmount : payment.amount;
    this.validateAmount(paidAmount, 'paidAmount');

    const marked = await this.paymentRepository.markPaid(id, {
      paidAmount,
      billImg: data.billImg,
      status: PAYMENT_STATUS.PAID,
    });
    if (!marked) {
      throw new AppError("Khoản thanh toán đã được xác nhận hoặc không còn tồn tại", 409);
    }

    await this.logAction(
      LOG_ACTION.ACTION_MARK_PAID,
      actor,
      `payment:${id}`,
      "Xác nhận đã thanh toán",
      payment,
      marked,
    );

    return marked;
  }

  async delete(id, actor = {}) {
    const payment = await this.get(id);

    await this.paymentRepository.delete(id);

    await this.logAction(
      LOG_ACTION.ACTION_DELETE,
      actor,
      `payment:${id}`,
      "Xóa khoản thanh toán",
      payment,
      null,
    );

    return true;
  }

  async logAction(action, actor, target, detail, oldData, newData) {
    try {
      await this.auditLogService.create({
        logActor: actor.actorId || null,
        logAction: action,
        logTarget: target,
        logResult: "success",
        logDetail: detail,
        ipAddress: actor.ipAddress || null,
        userAgent: actor.userAgent || null,
        status: "success",
        oldData,
        newData,
      });
    } catch (error) {
      console.error("Ghi audit log thất bại:", error.message);
    }
  }
}

module.exports = PaymentService;
