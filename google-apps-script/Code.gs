/**
 * GLITCH Lounge Manager — Apps Script backend.
 *
 * Two storage strategies are used deliberately:
 *  - AppState (rooms/stock-view/menu/sessions/shifts) stays as one JSON
 *    blob in a single cell — it's small and bounded.
 *  - RawMaterials / Suppliers / RecurringExpenses / Batches / Ledger are
 *    real rows in their own sheet tabs. A financial ledger grows forever,
 *    and a single Sheet cell caps out at 50,000 characters — row storage
 *    is the only sane way to keep an ever-growing ledger.
 *
 * FIFO costing: raw material purchases are logged as Batches (qty + unit
 * cost + purchase date). When a room is checked out, ingredient usage for
 * everything ordered is consumed from the OLDEST batch with stock left
 * first, and the actual cost paid for those units becomes the session's
 * COGS. Stock is NOT deducted at order-add time — only reserved (checked
 * against pending orders across all rooms) — so editing a live order
 * before checkout never needs to "refund" anything.
 *
 * Anti-theft: any purchase/expense a CASHIER submits is logged as
 * `pending` and has ZERO effect on inventory or cash until an admin
 * explicitly approves it. Admin-submitted entries are auto-approved.
 * A receipt photo (uploaded to Drive) is mandatory to submit at all.
 *
 * Whenever you edit this file, you must create a NEW deployment version
 * (Deploy -> Manage deployments -> pencil icon -> Version: New version -> Deploy)
 * for changes to take effect on the live URL. Just saving is not enough.
 */

const ACCOUNTS_SHEET = "Accounts";
const STATE_SHEET = "AppState";
const RECEIPTS_FOLDER = "GLITCH Receipts";

function getSecret_() {
  return PropertiesService.getScriptProperties().getProperty("SECRET");
}

function sha256Hex_(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.map(function (b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? "0" + v : v;
  }).join("");
}

function getSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  return sheet;
}

function newId_(prefix) {
  return prefix + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
}

function initSheets() {
  const accounts = getSheet_(ACCOUNTS_SHEET);
  accounts.clear();
  accounts.appendRow(["username", "password_hash", "role"]);
  accounts.appendRow(["admin", sha256Hex_("admin123"), "admin"]);
  accounts.appendRow(["cashier1", sha256Hex_("cashier123"), "cashier"]);

  const state = getSheet_(STATE_SHEET);
  state.clear();
  state.appendRow(["key", "value"]);
  state.appendRow(["app", JSON.stringify(defaultAppState_())]);

  ["RawMaterials", "Suppliers", "RecurringExpenses", "Batches", "Ledger", "VoidRequests", "ActivityLogs", "Sessions", "Shifts", "StaffOrders", "StaffMembers", "StaffAllowanceUsage", "RestockLog", "BusinessDays", "EventBookings"].forEach(function (name) {
    const sheet = getSheet_(name);
    sheet.clear();
    sheet.appendRow(sheetObjectHeaders_(name));
  });

  // Seed raw materials matching the old built-in stock list, and a couple
  // of starter batches so the shop has usable stock on first run.
  const materials = [
    { id: "coffee", name: "Coffee Beans", unit: "g", minStockAlert: 300 },
    { id: "milk", name: "Milk", unit: "ml", minStockAlert: 800 },
    { id: "sugar", name: "Sugar", unit: "g", minStockAlert: 200 },
    { id: "cups", name: "Paper Cups", unit: "pcs", minStockAlert: 40 },
    { id: "soda", name: "Soda Cans", unit: "pcs", minStockAlert: 20 },
    { id: "chips", name: "Potato Chips", unit: "pcs", minStockAlert: 15 },
  ];
  materials.forEach(function (m) { appendObject_("RawMaterials", m); });

  const now = Date.now();
  const starterBatches = [
    { id: newId_("batch"), materialId: "coffee", supplierId: null, qtyPurchased: 2000, qtyRemaining: 2000, unitCost: 0.02, purchasedAt: now, source: "stockedBatch" },
    { id: newId_("batch"), materialId: "milk", supplierId: null, qtyPurchased: 5000, qtyRemaining: 5000, unitCost: 0.01, purchasedAt: now, source: "stockedBatch" },
    { id: newId_("batch"), materialId: "sugar", supplierId: null, qtyPurchased: 1500, qtyRemaining: 1500, unitCost: 0.01, purchasedAt: now, source: "stockedBatch" },
    { id: newId_("batch"), materialId: "cups", supplierId: null, qtyPurchased: 200, qtyRemaining: 200, unitCost: 0.5, purchasedAt: now, source: "stockedBatch" },
    { id: newId_("batch"), materialId: "soda", supplierId: null, qtyPurchased: 100, qtyRemaining: 100, unitCost: 0.8, purchasedAt: now, source: "stockedBatch" },
    { id: newId_("batch"), materialId: "chips", supplierId: null, qtyPurchased: 80, qtyRemaining: 80, unitCost: 0.6, purchasedAt: now, source: "stockedBatch" },
  ];
  starterBatches.forEach(function (b) { appendObject_("Batches", b); });
}

function defaultAppState_() {
  const menu = [
    { id: "latte", name: "Latte", price: 4.5, category: "Hot Drinks", ingredients: [{ stockId: "coffee", qty: 18 }, { stockId: "milk", qty: 200 }, { stockId: "cups", qty: 1 }] },
    { id: "espresso", name: "Espresso", price: 3.0, category: "Hot Drinks", ingredients: [{ stockId: "coffee", qty: 18 }, { stockId: "cups", qty: 1 }] },
    { id: "soda-drink", name: "Soda", price: 2.5, category: "Soft Drinks", ingredients: [{ stockId: "soda", qty: 1 }] },
    { id: "chips-snack", name: "Chips", price: 2.0, category: "Extras", ingredients: [{ stockId: "chips", qty: 1 }] },
  ];
  const rooms = [];
  for (let i = 1; i <= 8; i++) {
    rooms.push({ id: "room-" + i, name: "Room " + i, isVip: false, hourlyRate: 0, singleRate: 5, multiRate: 8, rateMode: null, status: "available", startedAt: null, orders: [], zone: "room", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
  }
  rooms.push({ id: "room-vip", name: "VIP", isVip: true, hourlyRate: 0, singleRate: 10, multiRate: 15, rateMode: null, status: "available", startedAt: null, orders: [], zone: "room", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
  for (let i = 1; i <= 6; i++) {
    rooms.push({ id: "lounge-" + i, name: "Lounge Table " + i, isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "available", startedAt: null, orders: [], zone: "lounge", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
  }
  for (let i = 1; i <= 6; i++) {
    rooms.push({ id: "owner-" + i, name: "Owner Table " + i, isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "available", startedAt: null, orders: [], zone: "lounge", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: true, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
  }
  // Wasted / Marketing virtual table — always "active" (no start/end
  // step), a permanent fixture. Items added here deduct real inventory
  // but settle instantly as a Marketing/Waste expense, never revenue.
  rooms.push({ id: "waste-marketing", name: "Wasted / Marketing / هدر وماركتينج", isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "active", startedAt: Date.now(), orders: [], zone: "waste", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
  return {
    rooms: rooms, menu: menu, sessions: [], activity: [], cashRecords: [],
    actualCashInput: 0, shifts: [], activeShiftId: null, businessDayId: null, orderCounter: 0, fraudThresholdPercent: 2,
    geofenceEnabled: false, cafeLat: 0, cafeLng: 0, geofenceRadiusMeters: 50,
  };
}

// Great-circle distance in meters between two lat/lng points.
function haversineMeters_(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = function (d) { return (d * Math.PI) / 180; };
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Returns an error string if the coords fail the geofence check, else null.
// Skipped entirely if the admin hasn't enabled/configured a real location yet.
function checkGeofence_(state, lat, lng) {
  if (!state.geofenceEnabled) return null;
  if (typeof lat !== "number" || typeof lng !== "number") {
    return "Location is required to open or close a shift.";
  }
  const distance = haversineMeters_(state.cafeLat, state.cafeLng, lat, lng);
  if (distance > state.geofenceRadiusMeters) {
    return "Access Denied: You must be physically present at the venue to open/close a shift.";
  }
  return null;
}

// Role of whoever sent the request being handled right now (set in
// doPost). Anyone who is not an admin gets sales history / revenue
// aggregates stripped from the response (defense in depth -- the web
// server layer enforces the same rule before anything reaches a browser).
var CALLER_ROLE_ = null;

function redactStateForCashier_(state) {
  if (!state || typeof state !== "object") return state;
  const s = Object.assign({}, state);
  const active = Array.isArray(s.shifts) ? s.shifts.filter(function (sh) { return sh.id === s.activeShiftId; })[0] : null;
  s.sessions = Array.isArray(s.sessions) && s.activeShiftId ? s.sessions.filter(function (x) { return x.shiftId === s.activeShiftId; }) : [];
  s.businessDays = [];
  s.activity = [];
  s.cashRecords = [];
  s.shifts = active ? [Object.assign({}, active, { expectedCash: null, closingActualCash: null, discrepancy: null })] : [];
  return s;
}

function redactForRole_(obj, role) {
  if (role === "admin" || !obj || typeof obj !== "object") return obj;
  const out = Object.assign({}, obj);
  if (out.state) out.state = redactStateForCashier_(out.state);
  if (out.orphaned && typeof out.orphaned === "object") {
    out.orphaned = Object.assign({}, out.orphaned, { total: 0, sessionsTotal: 0, expensesTotal: 0 });
  }
  if ("total" in out && "count" in out) out.total = 0;
  // Waste entries: a cashier may log waste, but never sees what it cost.
  const stripCost = function (w) { return (w && typeof w === "object" && "wastedQty" in w) ? Object.assign({}, w, { unitCost: 0, totalCost: 0 }) : w; };
  if (out.invoice) out.invoice = stripCost(out.invoice);
  if (Array.isArray(out.items)) out.items = out.items.map(stripCost);
  return out;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(redactForRole_(obj, CALLER_ROLE_))).setMimeType(ContentService.MimeType.JSON);
}

function requireRole_(username, allowedRoles) {
  if (!username) throw new Error("Missing username");
  const { rows } = accountsRows_();
  const row = rows.find((r) => r[0] === username);
  if (!row) throw new Error("Unknown user: " + username);
  const actualRole = row[2];
  if (allowedRoles.indexOf(actualRole) === -1) {
    throw new Error("Forbidden: '" + username + "' has role '" + actualRole + "', requires " + allowedRoles.join(" or "));
  }
  return actualRole;
}

// ---------- Generic row-object storage for the financial sheets ----------

function sheetObjectHeaders_(name) {
  const map = {
    RawMaterials: ["id", "name", "unit", "minStockAlert", "unitCost", "actualStock", "actualStockUpdatedAt", "actualStockUpdatedBy", "openingStock", "category", "storageLocation", "lastPurchaseCost"],
    Suppliers: ["id", "name", "contact", "category"],
    RecurringExpenses: ["id", "name", "amount", "active"],
    Batches: ["id", "materialId", "supplierId", "qtyPurchased", "qtyRemaining", "unitCost", "purchasedAt", "source", "invoiceId", "ledgerId"],
    Ledger: ["id", "ts", "amount", "direction", "type", "category", "description", "supplierId", "staffUsername", "status", "receiptUrl", "paidFromDrawer", "shiftId", "materialId", "qty", "unitCost", "paymentSource", "paymentStatus", "backdated", "expenseDate", "expenseScope", "linkedPaymentId", "invoiceId"],
    PurchaseInvoices: ["id", "supplierId", "supplierName", "invoiceDate", "paymentType", "totalAmount", "createdAt", "createdBy", "paymentSource", "referenceNumber"],
    PurchaseInvoiceItems: ["id", "invoiceId", "materialId", "materialName", "qty", "unitPrice", "subtotal"],
    SupplierPayments: ["id", "supplierId", "ts", "amount", "paymentSource", "note", "recordedBy", "ledgerEntryId", "invoiceId"],
    VoidRequests: ["id", "ts", "roomId", "roomName", "menuItemId", "itemName", "qty", "unitPrice", "billValue", "reason", "status", "cashierUsername", "waiterName", "shiftId", "approvedBy", "approvedAt", "cogs", "applied", "applyError"],
    ActivityLogs: ["id", "ts", "actorUsername", "actorRole", "actionType", "location", "riskLevel", "description", "before", "after", "shiftId"],
    Sessions: ["id", "orderNumber", "roomId", "roomName", "startedAt", "endedAt", "durationSec", "timeCost", "orders", "ordersCost", "total", "cogs", "discountAmount", "discountLabel", "timeDiscountAmount", "timeDiscountLabel", "ordersDiscountAmount", "ordersDiscountLabel", "splitBill", "paymentMethod", "cashAmount", "visaAmount", "instapayAmount", "shiftId", "rateSegments", "subtotal", "vatAmount", "vatRate"],
    Shifts: ["id", "cashierUsername", "openedAt", "closedAt", "openingBalance", "closingActualCash", "expectedCash", "discrepancy", "forced", "openedLat", "openedLng", "closedLat", "closedLng", "businessDayId", "kotCounter"],
    StaffOrders: ["id", "ts", "staffName", "items", "totalAmount", "cogs", "processedBy", "shiftId"],
    StaffMembers: ["id", "name", "active"],
    StaffAllowanceUsage: ["id", "shiftId", "staffId", "teaClaimed", "coffeeClaimed"],
    EventBookings: ["id", "customerName", "phoneNumber", "roomId", "roomName", "eventAt", "depositAmount", "depositPaymentMethod", "description", "status", "createdAt", "createdBy", "eventEndAt", "packageType", "guestCount", "totalPackagePrice"],
    RestockLog: ["id", "ts", "materialId", "materialName", "qtyAdded", "carryoverAdded", "newTotal", "unitCost", "performedBy"],
    WasteInvoices: ["id", "invoiceNumber", "ts", "materialId", "materialName", "unit", "wastedQty", "reason", "reasonLabel", "note", "unitCost", "totalCost", "loggedBy", "shiftId"],
    InventorySnapshots: ["id", "month", "archivedAt", "materialId", "materialName", "unit", "category", "openingBalance", "purchasesIn", "salesWasteOut", "finalSystemBalance", "finalActualCount", "unitCost", "totalValue", "archivedBy"],
    BusinessDays: ["id", "label", "openedAt", "closedAt", "totalRevenue", "totalCash", "totalVisa", "totalInstapay", "totalExpenses", "netProfit", "shiftCount", "closedBy", "vatTotal", "netSales"],
    DailyReconciliations: ["id", "shiftId", "dateLabel", "recordedAt", "recordedBy", "totalRevenue", "instapayTotal", "visaTotal", "expensesTotal", "expectedCash", "actualCash", "variance", "vatTotal", "netSales"],
  };
  return map[name];
}

// Sessions carry an `orders` array, which the generic row helpers can't
// serialize on their own — JSON-encode/decode just that one field. A
// single session's own JSON is small (one order list), nowhere near the
// per-cell limit that broke the old single-blob-holds-everything design.
// 14% Value Added Tax, charged ON TOP of the check (exclusive). Menu prices,
// room rates and time charges are unchanged: the check's net amount is the
// SUBTOTAL, VAT is 14% of it, GRAND TOTAL is the sum (all rounded to 2dp).
const VAT_RATE = 0.14;
function vatBreakdown_(netAmount) {
  const subtotal = Math.round((Number(netAmount) || 0) * 100) / 100;
  const vatAmount = Math.round(subtotal * VAT_RATE * 100) / 100;
  const total = Math.round((subtotal + vatAmount) * 100) / 100;
  return { subtotal: subtotal, vatAmount: vatAmount, total: total, vatRate: VAT_RATE };
}
function sessionToRow_(s) {
  return {
    id: s.id, orderNumber: s.orderNumber || 0, roomId: s.roomId, roomName: s.roomName, startedAt: s.startedAt, endedAt: s.endedAt,
    durationSec: s.durationSec, timeCost: s.timeCost, orders: JSON.stringify(s.orders || []),
    ordersCost: s.ordersCost, total: s.total, cogs: s.cogs,
    discountAmount: s.discountAmount || 0, discountLabel: s.discountLabel || null,
    timeDiscountAmount: s.timeDiscountAmount || 0, timeDiscountLabel: s.timeDiscountLabel || null,
    ordersDiscountAmount: s.ordersDiscountAmount || 0, ordersDiscountLabel: s.ordersDiscountLabel || null,
    splitBill: !!s.splitBill,
    paymentMethod: s.paymentMethod, cashAmount: s.cashAmount, visaAmount: s.visaAmount,
    instapayAmount: s.instapayAmount, shiftId: s.shiftId,
    rateSegments: JSON.stringify(s.rateSegments || []),
    // 14% VAT breakdown. total = subtotal + vatAmount (the grand total paid).
    subtotal: s.subtotal == null ? s.total : s.subtotal, vatAmount: s.vatAmount || 0, vatRate: s.vatRate || 0,
  };
}
function rowToSession_(r) {
  let orders = [];
  try { orders = JSON.parse(r.orders || "[]"); } catch (e) { orders = []; }
  let rateSegments = [];
  try { rateSegments = JSON.parse(r.rateSegments || "[]"); } catch (e) { rateSegments = []; }
  return Object.assign({}, r, {
    orders: orders, rateSegments: rateSegments, splitBill: !!r.splitBill, orderNumber: Number(r.orderNumber) || 0,
    discountAmount: Number(r.discountAmount) || 0, discountLabel: r.discountLabel || null,
    timeDiscountAmount: Number(r.timeDiscountAmount) || 0, timeDiscountLabel: r.timeDiscountLabel || null,
    ordersDiscountAmount: Number(r.ordersDiscountAmount) || 0, ordersDiscountLabel: r.ordersDiscountLabel || null,
    // Sales made before VAT existed have no VAT columns: they read as VAT-free (subtotal === total).
    vatAmount: Number(r.vatAmount) || 0, vatRate: Number(r.vatRate) || 0,
    subtotal: (r.subtotal === null || r.subtotal === undefined) ? Number(r.total) || 0 : Number(r.subtotal),
  });
}
function readSessions_() {
  return readObjects_("Sessions").map(rowToSession_).sort((a, b) => b.endedAt - a.endedAt);
}
function appendSessionRow_(s) {
  appendObject_("Sessions", sessionToRow_(s));
}
function readShifts_() {
  return readObjects_("Shifts")
    .map(function (r) { return Object.assign({}, r, { forced: !!r.forced }); })
    .sort(function (a, b) { return b.openedAt - a.openedAt; });
}
function staffOrderToRow_(o) {
  return {
    id: o.id, ts: o.ts, staffName: o.staffName, items: JSON.stringify(o.items || []),
    totalAmount: o.totalAmount, cogs: o.cogs, processedBy: o.processedBy, shiftId: o.shiftId,
  };
}
function rowToStaffOrder_(r) {
  let items = [];
  try { items = JSON.parse(r.items || "[]"); } catch (e) { items = []; }
  return Object.assign({}, r, { items: items });
}
function readStaffOrders_() {
  return readObjects_("StaffOrders").map(rowToStaffOrder_).sort(function (a, b) { return b.ts - a.ts; });
}
function readBusinessDays_() {
  return readObjects_("BusinessDays").sort(function (a, b) { return b.openedAt - a.openedAt; });
}

// Each void reason carries its own inventory/ledger consequence, per spec.
// "Wrong Input" never touches inventory (nothing was made yet). The other
// three consume ingredients via FIFO — the item WAS made — and route the
// resulting cost to a distinct admin-visible ledger category rather than
// counting it as lost menu-price revenue (which was never earned).
const VOID_REASONS = {
  wrongInput: { label: "Wrong Input (Before Preparation)", deductsInventory: false, ledgerCategory: null },
  spilled: { label: "Spilled / Damaged by Staff", deductsInventory: true, ledgerCategory: "Operational Waste / Damaged Goods" },
  customerRejected: { label: "Customer Rejected (Taste/Quality)", deductsInventory: true, ledgerCategory: "Customer Satisfaction Waste" },
  complimentary: { label: "Complimentary / VIP Gift (Free)", deductsInventory: true, ledgerCategory: "Marketing & Hospitality (Comps)" },
};

function ensureHeaders_(sheet, headers) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    return;
  }
  // Migration for existing sheets: readObjects_/appendObject_ always use
  // THIS headers array (not whatever the sheet's row 1 actually says) to
  // decide column position — so data stays correct either way. But if a
  // feature adds new columns and this sheet predates that, its visible
  // header row would silently fall behind reality. Extend it to match.
  const currentHeaderRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  if (currentHeaderRow.length < headers.length) {
    sheet.getRange(1, currentHeaderRow.length + 1, 1, headers.length - currentHeaderRow.length)
      .setValues([headers.slice(currentHeaderRow.length)]);
  }
}

function readObjects_(sheetName) {
  const headers = sheetObjectHeaders_(sheetName);
  const sheet = getSheet_(sheetName);
  ensureHeaders_(sheet, headers);
  const values = sheet.getDataRange().getValues();
  const rows = values.slice(1);
  return rows.filter((r) => r[0] !== "" && r[0] !== null).map((r) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = r[i] === "" ? null : r[i]; });
    return obj;
  });
}

function appendObject_(sheetName, obj) {
  const headers = sheetObjectHeaders_(sheetName);
  const sheet = getSheet_(sheetName);
  ensureHeaders_(sheet, headers);
  sheet.appendRow(headers.map((h) => (obj[h] === undefined || obj[h] === null ? "" : obj[h])));
}

function findRowIndexById_(sheet, id) {
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (values[i][0] === id) return i + 1; // 1-indexed sheet row
  }
  return -1;
}

function updateObjectById_(sheetName, id, patch) {
  const headers = sheetObjectHeaders_(sheetName);
  const sheet = getSheet_(sheetName);
  const rowIdx = findRowIndexById_(sheet, id);
  if (rowIdx === -1) return false;
  const current = sheet.getRange(rowIdx, 1, 1, headers.length).getValues()[0];
  const merged = headers.map((h, i) => (patch[h] !== undefined ? (patch[h] === null ? "" : patch[h]) : current[i]));
  sheet.getRange(rowIdx, 1, 1, headers.length).setValues([merged]);
  return true;
}

function deleteObjectById_(sheetName, id) {
  const sheet = getSheet_(sheetName);
  const rowIdx = findRowIndexById_(sheet, id);
  if (rowIdx === -1) return false;
  sheet.deleteRow(rowIdx);
  return true;
}

// ---------- Receipts (Google Drive) ----------

function receiptsFolder_() {
  const folders = DriveApp.getFoldersByName(RECEIPTS_FOLDER);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(RECEIPTS_FOLDER);
}

// Deliberately NOT under the script lock — Drive I/O is slow and shouldn't
// stall unrelated requests (room orders, logins, etc.) while it runs.
function uploadReceipt_(base64Data, mimeType, filename) {
  const folder = receiptsFolder_();
  const blob = Utilities.newBlob(Utilities.base64Decode(base64Data), mimeType || "image/jpeg", filename);
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  // file.getUrl() returns Drive's VIEWER page (drive.google.com/file/d/.../view)
  // — that's an HTML page for a human to open in a browser tab, not raw
  // image bytes, so it silently fails to render inside an <img> tag (the
  // browser requests it, gets back an HTML document, and the image just
  // never appears — no visible error, which is exactly why this went
  // unnoticed). This direct-content URL format is what actually serves
  // the image itself and works correctly as an <img src>.
  return "https://lh3.googleusercontent.com/d/" + file.getId();
}

// ---------- Activity Log — The Black Box ----------
// Write-Once, Read-Many. There is no updateActivityLog / deleteActivityLog
// function anywhere in this file, and there must never be one — that
// omission IS the immutability guarantee at the application level. (A
// person with direct edit access to the underlying Google Sheet could
// still hand-edit a cell; that's a limitation of Sheets as a datastore,
// not something any app-level code can prevent.)
const ACTION_RISK = {
  LOGIN_SUCCESS: "green", LOGIN_FAILED: "red",
  START_SHIFT: "green", END_SHIFT: "green", FORCE_END_SHIFT: "yellow",
  GEOFENCE_DENIED: "red",
  ROOM_STARTED: "green", ITEM_ADDED: "green", ITEM_QTY_CHANGED: "green", ITEM_NOTE_SET: "green",
  ROOM_PAUSED: "green", ROOM_RESUMED: "green", BUSINESS_DAY_CLOSED: "yellow", PRODUCTION_RESET: "red", WASTE_MARKETING_LOGGED: "yellow", ROOM_TIME_EXTENDED: "green",
  ORDER_ITEM_TRANSFERRED: "red", SESSION_TIME_SPLIT_ADJUSTED: "red", EXPENSES_LEDGER_CLEARED: "red",
  EVENT_BOOKING_CREATED: "green", EVENT_BOOKING_UPDATED: "green", EVENT_BOOKING_DELETED: "yellow",
  FIXED_MONTHLY_COST_LOGGED: "green", FIXED_MONTHLY_COST_UPDATED: "yellow", FIXED_MONTHLY_COST_DELETED: "yellow",
  ROOM_AVATAR_UPDATED: "green",
  ROOM_ADDED: "green", ROOM_DELETED: "yellow",
  ORPHANED_ORDERS_RECONCILED: "yellow",
  CHECKOUT: "green", CHECKOUT_SPLIT_BILL: "yellow",
  VOID_REQUESTED: "red", VOID_APPROVED: "red", VOID_DENIED: "yellow", UNDO_ACTION: "red",
  UNAPPROVED_VOID_ROUTED: "red", UNAPPROVED_VOID_RECONCILED: "yellow", UNAPPROVED_VOID_FLAGGED: "red",
  EXPENSE_LOGGED: "yellow", EXPENSE_APPROVED: "yellow", EXPENSE_REJECTED: "yellow",
  RECURRING_EXPENSE_PAID: "yellow",
  ROOM_RATE_CHANGED: "red", MENU_PRICE_CHANGED: "red",
  SESSION_TRANSFERRED: "yellow", SPLIT_INTERFACE_OPENED: "yellow", SESSION_SPLIT: "yellow",
  ACCOUNT_CREATED: "yellow", ACCOUNT_ROLE_CHANGED: "red", ACCOUNT_PASSWORD_CHANGED: "yellow", ACCOUNT_DELETED: "red",
  RAW_MATERIAL_COST_CONTEXT: "yellow", SUPPLIER_CHANGED: "yellow", STOCK_ADJUSTED: "yellow", STOCK_RESTOCKED: "green", ACTUAL_STOCK_SET: "yellow",
  MENU_CATALOG_IMPORTED: "yellow", STAFF_ORDER_LOGGED: "yellow",
  FRAUD_THRESHOLD_CHANGED: "yellow", GEOFENCE_CONFIG_CHANGED: "yellow",
  BACKDATED_EXPENSE_LOGGED: "red",
  EXPENSE_EDITED: "red", EXPENSE_DELETED: "red",
  ORDER_MOVED_SHIFT: "red",
  CHECK_REOPENED: "red", CHECK_REOPEN_RESOLVED: "yellow",
};
function riskFor_(actionType) {
  return ACTION_RISK[actionType] || "green";
}

// `before`/`after` should be small plain objects (or omitted) — they get
// JSON.stringify'd here. `location` is free text: a room name, shift id,
// or similar human-readable context for where the action happened.
// A single Google Sheets cell has a hard 50,000 character ceiling.
// This is a defensive backstop, not the primary fix for any specific
// feature that logs too much data -- it exists so a future mistake
// like that can never again throw a fatal "input contains more than
// the maximum of 50000 characters" error and halt an entire action;
// it just loses detail on that one oversized log entry instead.
var ACTIVITY_LOG_FIELD_LIMIT = 45000;
function safeStringifyForLog_(obj) {
  const json = JSON.stringify(obj);
  if (json.length <= ACTIVITY_LOG_FIELD_LIMIT) return json;
  // The preview slice is itself already-escaped JSON text -- wrapping
  // it as a string VALUE inside another JSON.stringify re-escapes
  // every quote and backslash in it, which can nearly double its
  // length. Budget for the worst case rather than slicing close to
  // the limit and overshooting it after re-escaping.
  const preview = json.slice(0, Math.floor(ACTIVITY_LOG_FIELD_LIMIT / 2) - 200);
  return JSON.stringify({ truncated: true, originalLength: json.length, preview: preview });
}

function logActivity_(params) {
  appendObject_("ActivityLogs", {
    id: newId_("log"),
    ts: params.ts || Date.now(),
    actorUsername: params.actorUsername || "unknown",
    actorRole: params.actorRole || "unknown",
    actionType: params.actionType,
    location: params.location || "",
    riskLevel: params.riskLevel || riskFor_(params.actionType),
    description: params.description || "",
    before: params.before !== undefined ? safeStringifyForLog_(params.before) : "",
    after: params.after !== undefined ? safeStringifyForLog_(params.after) : "",
    shiftId: params.shiftId || null,
  });
}

// Best-effort role lookup for logging purposes (doesn't throw on unknown user).
function roleForUsername_(username) {
  const { rows } = accountsRows_();
  const row = rows.find((r) => r[0] === username);
  return row ? row[2] : "unknown";
}

// ---------- Business logic (pure-ish functions over the state object) ----------

function pushActivity_(state, message) {
  state.activity = [
    { id: "a-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6), ts: Date.now(), message: message },
    ...state.activity,
  ].slice(0, 100);
  return state;
}

function bizSetRoomRate_(state, roomId, singleRate, multiRate) {
  state.rooms = state.rooms.map((r) => (r.id === roomId ? Object.assign({}, r, { singleRate: singleRate, multiRate: multiRate }) : r));
  return state;
}

function bizRenameRoom_(state, roomId, name) {
  const trimmed = (name || "").trim();
  if (!trimmed) return { ok: false, error: "Name cannot be empty", state: state };
  state.rooms = state.rooms.map((r) => (r.id === roomId ? Object.assign({}, r, { name: trimmed }) : r));
  return { ok: true, state: state };
}

function bizAddOwnerTable_(state, name) {
  const trimmed = (name || "").trim();
  const ownerCount = state.rooms.filter(function (r) { return r.isOwnerTable; }).length;
  const finalName = trimmed || ("Owner Table " + (ownerCount + 1));
  const newRoom = {
    id: newId_("owner"), name: finalName, isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0,
    rateMode: null, status: "available", startedAt: null, orders: [], zone: "lounge",
    splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: true, isPaused: false,
    pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
  };
  state.rooms = state.rooms.concat([newRoom]);
  return { ok: true, state: state, room: newRoom };
}

// Deletes an owner table entirely — refuses if it has an active,
// unbilled session (an admin needs to check the customer out or
// force-void it first) so a table can never vanish out from under a
// live check, silently discarding whatever was on it.
function bizDeleteOwnerTable_(state, roomId) {
  const room = state.rooms.find(function (r) { return r.id === roomId; });
  if (!room) return { ok: false, error: "Table not found.", state: state };
  if (!room.isOwnerTable) return { ok: false, error: "This isn't an owner table.", state: state };
  if (room.status === "active") return { ok: false, error: "This table has an active, unbilled session — check it out or clear it first.", state: state };
  state.rooms = state.rooms.filter(function (r) { return r.id !== roomId; });
  return { ok: true, state: state, room: room };
}

// Birthday sessions: standard (Multi) room pricing + 1x this menu item put on
// the check automatically. Looked up by id, then by its Arabic name (an admin
// may have created it by hand), and seeded with a default price only if
// neither exists -- afterwards the admin changes the price in Menu settings
// and new Birthday sessions pick it up.
const BIRTHDAY_ITEM_ID = "item-birthday-decor";
const BIRTHDAY_ITEM_NAME = "ديكور عيد ميلاد";
const BIRTHDAY_ITEM_DEFAULT_PRICE = 150;
function ensureBirthdayItem_(state) {
  let item = state.menu.filter(function (m) { return m.id === BIRTHDAY_ITEM_ID; })[0] ||
    state.menu.filter(function (m) { return String(m.name || "").trim() === BIRTHDAY_ITEM_NAME || String(m.nameAr || "").trim() === BIRTHDAY_ITEM_NAME; })[0];
  if (!item) {
    item = { id: BIRTHDAY_ITEM_ID, name: BIRTHDAY_ITEM_NAME, nameAr: BIRTHDAY_ITEM_NAME, price: BIRTHDAY_ITEM_DEFAULT_PRICE, category: "Extras", ingredients: [] };
    state.menu = state.menu.concat([item]);
  }
  return item;
}

function bizStartRoom_(state, roomId, rateMode, opts) {
  if (!state.activeShiftId) return { ok: false, error: "No active shift — open a shift before starting a room.", state: state };
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room || room.status === "active") return { ok: true, state: state };
  let hourlyRate = 0;
  let mode = null;
  const birthday = !!(opts && opts.birthday) && room.zone === "room";
  if (birthday) rateMode = "multi"; // birthday bookings run on the standard (Multi) room rate
  if (room.zone === "room") {
    if (rateMode !== "single" && rateMode !== "multi") {
      return { ok: false, error: "Select a Single or Multi rate to start this room.", state: state };
    }
    hourlyRate = rateMode === "single" ? room.singleRate : room.multiRate;
    mode = rateMode;
  }
  const now = Date.now();
  // Default Water Bottle: every new table session starts with 1x Water
  // already on the check — cashier can freely adjust or remove it (see
  // the setOrderLineQty bypass for this specific item, no approval
  // needed) if the customer doesn't want it.
  const waterItem = state.menu.find((m) => m.id === "item-water");
  const initialOrders = waterItem ? [{ menuItemId: waterItem.id, name: waterItem.name, qty: 1, price: waterItem.price }] : [];
  state.rooms = state.rooms.map((r) =>
    r.id === roomId ? Object.assign({}, r, { status: "active", startedAt: now, orders: initialOrders, hourlyRate: hourlyRate, rateMode: mode, isBirthday: birthday, timeAdjustmentSec: 0, isPaused: false, pausedAt: null, pausedDurationSec: 0, rateSegments: [] }) : r
  );
  pushActivity_(state, room.name + " session started" + (birthday ? " [BIRTHDAY]" : "") + (mode ? " (" + mode + " @ " + hourlyRate + " EGP/hr)" : ""));
  return { ok: true, state: state };
}

// Sum of qtyRemaining across every batch of a material — the raw physical
// stock on hand, untouched by orders that haven't been checked out yet.
function materialRemaining_(batches, materialId) {
  return batches.filter((b) => b.materialId === materialId).reduce((a, b) => a + (Number(b.qtyRemaining) || 0), 0);
}

// Ingredient qty already committed to orders sitting in ALL currently
// active rooms (not yet checked out, so batches haven't been touched yet).
function materialReserved_(rooms, menu, materialId) {
  let total = 0;
  rooms.forEach((room) => {
    room.orders.forEach((o) => {
      const item = menu.find((m) => m.id === o.menuItemId);
      if (!item) return;
      item.ingredients.forEach((ing) => {
        if (ing.stockId === materialId) total += ing.qty * o.qty;
      });
    });
  });
  return total;
}

// Once consumption happens immediately at order time (below), nothing
// stays "reserved but not yet consumed" — every active order's
// ingredients are already reflected in materialRemaining_ the moment
// they're added.
// Stock NEVER blocks a sale any more: if an ingredient is short, the sale
// still goes through and the shortfall is deducted as negative stock
// (consumeFifo_ records the over-consumption). So this only checks that
// the menu item exists.
function bizCanFulfill_(state, batches, menuItemId, addQty) {
  return !!state.menu.find((m) => m.id === menuItemId);
}

// Two lines for the same menu item only merge into one when their
// modifier selections are identical (order-independent) -- otherwise
// a "مضبوط" coffee and a "سادة" coffee for the same room would
// silently collapse into a single line.
function modifiersKey_(modifiers) {
  return (modifiers || []).slice().sort().join("\u0001");
}

function bizAddOrder_(state, batches, roomId, menuItemId, qty, modifiers) {
  if (!state.activeShiftId) return { ok: false, error: "No active shift — open a shift before taking orders.", state: state, touchedBatchIds: [], newBatches: [] };
  const item = state.menu.find((m) => m.id === menuItemId);
  if (!item) return { ok: false, error: "Item not found", state: state, touchedBatchIds: [], newBatches: [] };
  if (!bizCanFulfill_(state, batches, menuItemId, qty)) {
    return { ok: false, error: "Insufficient stock for " + item.name + "!", state: state, touchedBatchIds: [], newBatches: [] };
  }
  // Consumed the moment the order is placed — "Print Kitchen" happens
  // as part of this same action, not whenever the customer eventually
  // pays.
  let cogsDelta = 0;
  const touchedBatchIds = [];
  item.ingredients.forEach(function (ing) {
    const res = consumeFifo_(batches, ing.stockId, ing.qty * qty);
    cogsDelta += res.cost;
    touchedBatchIds.push.apply(touchedBatchIds, res.touched);
  });
  const room = state.rooms.find((r) => r.id === roomId);
  const newKey = modifiersKey_(modifiers);
  state.rooms = state.rooms.map((r) => {
    if (r.id !== roomId) return r;
    const existing = r.orders.find((o) => o.menuItemId === menuItemId && modifiersKey_(o.modifiers) === newKey);
    const newOrders = existing
      ? r.orders.map((o) => (o === existing ? Object.assign({}, o, { qty: o.qty + qty }) : o))
      : r.orders.concat([{ menuItemId: menuItemId, name: item.name, qty: qty, price: item.price, modifiers: (modifiers && modifiers.length) ? modifiers : undefined, printedQuantity: 0 }]);
    return Object.assign({}, r, { orders: newOrders, cogsAccrued: (r.cogsAccrued || 0) + cogsDelta });
  });
  pushActivity_(state, (room ? room.name : "Room") + " added " + qty + "x " + item.name);
  return { ok: true, state: state, touchedBatchIds: Array.from(new Set(touchedBatchIds)), newBatches: [] };
}

// Sets an order line to an EXACT qty (0 removes it). Ingredients were
// already consumed when this line was first added (or last increased)
// — an increase consumes the extra now; a decrease RESTORES exactly
// the delta being removed via a new batch, so a corrected quantity
// doesn't leave stock silently gone forever.
function bizSetOrderLineQty_(state, batches, roomId, menuItemId, qty) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state, touchedBatchIds: [], newBatches: [] };
  const line = room.orders.find((o) => o.menuItemId === menuItemId);
  if (!line) return { ok: false, error: "Item not on this check", state: state, touchedBatchIds: [], newBatches: [] };
  const item = state.menu.find((m) => m.id === menuItemId);
  const newQty = Math.max(0, Math.floor(qty));
  const delta = newQty - line.qty;

  if (delta > 0 && item && !bizCanFulfill_(state, batches, menuItemId, delta)) {
    return { ok: false, error: "Insufficient stock to increase " + item.name, state: state, touchedBatchIds: [], newBatches: [] };
  }

  let cogsDelta = 0;
  const touchedBatchIds = [];
  const newBatches = [];
  if (item && delta !== 0) {
    const now = Date.now();
    item.ingredients.forEach(function (ing) {
      const ingQty = ing.qty * Math.abs(delta);
      if (delta > 0) {
        const res = consumeFifo_(batches, ing.stockId, ingQty);
        cogsDelta += res.cost;
        touchedBatchIds.push.apply(touchedBatchIds, res.touched);
      } else {
        const matBatches = batches.filter(function (b) { return b.materialId === ing.stockId; });
        const newest = matBatches.reduce(function (a, b) { return (!a || b.purchasedAt > a.purchasedAt) ? b : a; }, null);
        const unitCost = newest ? newest.unitCost : 0;
        const res = restoreFifo_(batches, ing.stockId, ingQty, unitCost, now, "orderReduced");
        cogsDelta -= ingQty * unitCost;
        if (res.newBatch) newBatches.push(res.newBatch);
      }
    });
  }

  state.rooms = state.rooms.map((r) => {
    if (r.id !== roomId) return r;
    const orders = newQty <= 0
      ? r.orders.filter((o) => o.menuItemId !== menuItemId)
      : r.orders.map((o) => (o.menuItemId === menuItemId ? Object.assign({}, o, { qty: newQty, printedQuantity: Math.min(o.printedQuantity || 0, newQty) }) : o));
    return Object.assign({}, r, { orders: orders, cogsAccrued: (r.cogsAccrued || 0) + cogsDelta });
  });

  pushActivity_(
    state,
    room.name + ": " + (newQty <= 0 ? "removed " + line.name : "set " + line.name + " to x" + newQty),
  );
  return { ok: true, state: state, touchedBatchIds: Array.from(new Set(touchedBatchIds)), newBatches: newBatches };
}

// Sets/clears the barista prep note on a specific order line (e.g. "Extra
// Sugar", "Skimmed Milk"). Pure metadata — no stock or pricing effect.
function bizSetOrderLineNote_(state, roomId, menuItemId, notes) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state };
  const line = room.orders.find((o) => o.menuItemId === menuItemId);
  if (!line) return { ok: false, error: "Item not on this check", state: state };
  const trimmed = (notes || "").trim();
  state.rooms = state.rooms.map((r) => {
    if (r.id !== roomId) return r;
    return Object.assign({}, r, {
      orders: r.orders.map((o) => (o.menuItemId === menuItemId ? Object.assign({}, o, { notes: trimmed }) : o)),
    });
  });
  return { ok: true, state: state };
}

// Called once a kitchen ticket has actually printed successfully — marks
// exactly the line items that were on that ticket as printed UP TO
// their current quantity (not a boolean), so a subsequent increase to
// the same item automatically becomes the new printable delta. See the
// local server's identical function for the full reasoning.
function bizMarkOrdersPrintedToKitchen_(state, roomId, menuItemIds) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state };
  const idSet = {};
  (menuItemIds || []).forEach(function (id) { idSet[id] = true; });
  state.rooms = state.rooms.map((r) => {
    if (r.id !== roomId) return r;
    return Object.assign({}, r, {
      orders: r.orders.map((o) => (idSet[o.menuItemId] ? Object.assign({}, o, { printedQuantity: o.qty }) : o)),
    });
  });
  return { ok: true, state: state };
}

// Consumes qtyNeeded of a material from the OLDEST batch with stock left
// first (true FIFO), mutating `batches` in place. Returns the real cost of
// what was consumed and which batch ids changed (so only those get written
// back to the sheet).
function consumeFifo_(batches, materialId, qtyNeeded) {
  const relevant = batches
    .filter((b) => b.materialId === materialId && b.qtyRemaining > 0)
    .sort((a, b) => a.purchasedAt - b.purchasedAt);
  let remaining = qtyNeeded;
  let cost = 0;
  const touched = [];
  for (const b of relevant) {
    if (remaining <= 0) break;
    const take = Math.min(b.qtyRemaining, remaining);
    b.qtyRemaining = Math.round((b.qtyRemaining - take) * 1e6) / 1e6;
    cost += take * b.unitCost;
    remaining -= take;
    touched.push(b.id);
  }
  // NEVER block a sale for lack of stock: whatever the batches couldn't
  // cover is recorded as NEGATIVE stock (over-consumption) on the newest
  // batch -- or on a dedicated "overdraw" batch if the material has none.
  // The balance is the sum of all batches, so stock added later nets
  // against it automatically.
  const shortfallQty = Math.max(0, Math.round(remaining * 1e6) / 1e6);
  if (shortfallQty > 1e-9) {
    const newest = batches.filter((b) => b.materialId === materialId)
      .sort((a, b) => Number(b.purchasedAt) - Number(a.purchasedAt))[0];
    let overUnitCost = newest ? Number(newest.unitCost) || 0 : 0;
    if (newest) {
      newest.qtyRemaining = Math.round((Number(newest.qtyRemaining) - shortfallQty) * 1e6) / 1e6;
      touched.push(newest.id);
    } else {
      const mat = readObjects_("RawMaterials").find((m) => m.id === materialId);
      overUnitCost = mat ? Number(mat.unitCost) || 0 : 0;
      const debt = {
        id: "batch-overdraw-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7), materialId: materialId, supplierId: null,
        qtyPurchased: 0, qtyRemaining: -shortfallQty, unitCost: overUnitCost, purchasedAt: Date.now(), source: "overdraw",
      };
      appendObject_("Batches", debt);
      batches.push(debt);
      touched.push(debt.id);
    }
    cost += shortfallQty * overUnitCost;
    remaining = 0;
  }
  return { cost: cost, shortfall: shortfallQty, touched: touched };
}

// Counterpart to consumeFifo_ — adds stock BACK. See the matching
// comment in the local server's state.js for the full reasoning: true
// FIFO reversal isn't retained across the add -> reduce/void lifecycle,
// so this creates one new batch at the material's current cost instead.
function restoreFifo_(batches, materialId, qty, unitCost, now, source) {
  if (qty <= 1e-9) return { touched: [] };
  const id = "batch-restore-" + now + "-" + Math.random().toString(36).slice(2, 7);
  const batch = { id: id, materialId: materialId, supplierId: null, qtyPurchased: qty, qtyRemaining: qty, unitCost: unitCost || 0, purchasedAt: now, source: source || "orderRestore" };
  batches.push(batch);
  return { touched: [id], newBatch: batch };
}

const PAYMENT_METHODS = ["cash", "visa", "mixed_cash_visa", "mixed_cash_instapay"];

// Effective elapsed seconds since the room started, EXCLUDING all paused
// time (past pauses already accumulated in pausedDurationSec, plus the
// currently-in-progress pause if it's paused right now). This is the ONE
// place duration is computed from, so pausing genuinely stops billing
// everywhere: checkout, transfers, and split payments alike.
function effectiveDurationSec_(room, atTime) {
  if (!room.startedAt) return 0;
  const raw = (atTime - room.startedAt) / 1000;
  const pausedSoFar = (room.pausedDurationSec || 0) + (room.isPaused && room.pausedAt ? (atTime - room.pausedAt) / 1000 : 0);
  return Math.max(0, raw - pausedSoFar + (room.timeAdjustmentSec || 0));
}

// Total elapsed time (effectiveDurationSec_) never needs to change
// when the rate mode switches mid-session — it stays the single
// running total for the whole room. What DOES change is how that
// total gets priced: each completed rate segment is frozen with its
// own duration and rate at the moment of the switch, and only the
// remainder (total minus everything already frozen) is billed at
// whatever the CURRENT rate is. This is what makes "1hr Single + 45min
// Multi" work correctly without ever resetting the underlying timer.
function computeTimeCost_(room, totalElapsedSec) {
  const segments = room.rateSegments || [];
  let cost = 0;
  let frozenSec = 0;
  segments.forEach(function (seg) {
    cost += (seg.durationSec / 3600) * seg.hourlyRate;
    frozenSec += seg.durationSec;
  });
  const currentSegmentSec = Math.max(0, totalElapsedSec - frozenSec);
  cost += (currentSegmentSec / 3600) * (room.hourlyRate || 0);
  return cost;
}

// How much of the total elapsed time belongs to the CURRENT (still
// running) segment — total minus everything already frozen.
function currentSegmentElapsedSec_(room, totalElapsedSec) {
  const frozenSec = (room.rateSegments || []).reduce(function (a, seg) { return a + seg.durationSec; }, 0);
  return Math.max(0, totalElapsedSec - frozenSec);
}

function bizSwitchRateMode_(state, roomId, newMode) {
  const room = state.rooms.find(function (r) { return r.id === roomId; });
  if (!room) return { ok: false, error: "Room not found", state: state };
  if (room.zone !== "room") return { ok: false, error: "Mode switching only applies to timed rooms.", state: state };
  if (room.status !== "active") return { ok: false, error: "Room is not active.", state: state };
  if (newMode !== "single" && newMode !== "multi") return { ok: false, error: "Select Single or Multi.", state: state };
  if (room.rateMode === newMode) return { ok: true, state: state }; // already in that mode, nothing to do

  const now = Date.now();
  const totalElapsed = effectiveDurationSec_(room, now);
  const frozenDurationSec = currentSegmentElapsedSec_(room, totalElapsed);
  const newHourlyRate = newMode === "single" ? room.singleRate : room.multiRate;

  const newSegments = (room.rateSegments || []).concat([{
    rateMode: room.rateMode, hourlyRate: room.hourlyRate, durationSec: frozenDurationSec,
  }]);

  state.rooms = state.rooms.map(function (r) {
    return r.id === roomId ? Object.assign({}, r, { rateMode: newMode, hourlyRate: newHourlyRate, rateSegments: newSegments }) : r;
  });

  const mins = Math.round(frozenDurationSec / 60);
  pushActivity_(state, room.name + " switched " + room.rateMode + " → " + newMode + " (froze " + mins + " min @ " + room.hourlyRate + " EGP/hr)");
  return { ok: true, state: state };
}

// Moves qty units of one order line from sourceRoomId to targetRoomId.
// Purely a billing reassignment — the item's ingredients were already
// consumed from stock at the moment it was originally added to the
// source room, so no stock/COGS change happens here at all, only
// which room's bill the line sits on. Returns the before/after order
// arrays for both rooms so the caller can log a proper audit trail
// entry with exact original and updated values.
function bizTransferOrderItem_(state, sourceRoomId, targetRoomId, menuItemId, qty) {
  if (sourceRoomId === targetRoomId) return { ok: false, error: "Source and target must be different rooms/tables.", state: state };
  const source = state.rooms.find(function (r) { return r.id === sourceRoomId; });
  if (!source) return { ok: false, error: "Source room not found", state: state };
  const target = state.rooms.find(function (r) { return r.id === targetRoomId; });
  if (!target) return { ok: false, error: "Target room not found", state: state };
  if (target.status !== "active") return { ok: false, error: target.name + " is not active — start it before transferring items to it.", state: state };

  const line = source.orders.find(function (o) { return o.menuItemId === menuItemId; });
  if (!line) return { ok: false, error: "Item not found on the source room", state: state };
  const qtyNum = Number(qty);
  if (!qtyNum || qtyNum <= 0 || qtyNum > line.qty) return { ok: false, error: "Invalid quantity to transfer", state: state };

  const beforeSourceOrders = source.orders.map(function (o) { return Object.assign({}, o); });
  const beforeTargetOrders = target.orders.map(function (o) { return Object.assign({}, o); });
  const transferValue = qtyNum * line.price;

  state.rooms = state.rooms.map(function (r) {
    if (r.id === sourceRoomId) {
      const newOrders = qtyNum === line.qty
        ? r.orders.filter(function (o) { return o.menuItemId !== menuItemId; })
        : r.orders.map(function (o) { return o.menuItemId === menuItemId ? Object.assign({}, o, { qty: o.qty - qtyNum }) : o; });
      return Object.assign({}, r, { orders: newOrders });
    }
    if (r.id === targetRoomId) {
      const existing = r.orders.find(function (o) { return o.menuItemId === menuItemId; });
      const newOrders = existing
        ? r.orders.map(function (o) { return o.menuItemId === menuItemId ? Object.assign({}, o, { qty: o.qty + qtyNum }) : o; })
        : r.orders.concat([{ menuItemId: menuItemId, name: line.name, qty: qtyNum, price: line.price, printedQuantity: 0 }]);
      return Object.assign({}, r, { orders: newOrders });
    }
    return r;
  });

  const afterSource = state.rooms.find(function (r) { return r.id === sourceRoomId; });
  const afterTarget = state.rooms.find(function (r) { return r.id === targetRoomId; });

  pushActivity_(state, qtyNum + "x " + line.name + " transferred from " + source.name + " to " + target.name + " (" + transferValue.toFixed(2) + " EGP)");
  return {
    ok: true, state: state,
    sourceRoomName: source.name, targetRoomName: target.name, itemName: line.name, qty: qtyNum, transferValue: transferValue,
    beforeSourceOrders: beforeSourceOrders, afterSourceOrders: afterSource.orders,
    beforeTargetOrders: beforeTargetOrders, afterTargetOrders: afterTarget.orders,
  };
}

// Restores a previously closed check back to an active room/table —
// see the local server's identical function for the full reasoning.
// Two things this MUST get right: the room/table must not currently
// be occupied by something else, and the session record is REMOVED
// entirely once reopened (not just hidden), since its revenue is
// already reflected in past report totals — leaving it in place would
// double-count it the moment the room is checked out again.
function bizReopenSession_(state, session, username) {
  if (!state.activeShiftId) return { ok: false, error: "No active shift — open a shift before reopening a check.", state: state };
  const room = state.rooms.find(function (r) { return r.id === session.roomId; });
  if (!room) return { ok: false, error: "The original room/table no longer exists.", state: state };
  if (room.status === "active") return { ok: false, error: room.name + " is currently occupied by another active session — free it up first.", state: state };

  const now = Date.now();
  const newStartedAt = room.zone === "room" ? now - Math.round((session.durationSec || 0) * 1000) : (room.startedAt || now);

  const patch = {
    status: "active", startedAt: newStartedAt, orders: session.orders,
    isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0, rateSegments: [],
    // Snapshot of the check exactly as it stood before reopening —
    // carried on the room (part of the one JSON state blob, so this
    // persists with no schema change needed) until it's closed out
    // again. That next "endRoom" call reads this back to log a
    // CHECK_REOPEN_RESOLVED audit entry with a real old-vs-new diff
    // (see the endRoom case handler), instead of the reopen only ever
    // being a bare "was reopened" note with no eventual outcome.
    // Cleared on the room's next checkout or staff-order close either way.
    reopenedFrom: {
      originalSessionId: session.id, originalOrderNumber: session.orderNumber,
      originalTotal: session.total, originalOrders: session.orders,
      reopenedBy: username || "unknown", reopenedAt: now,
    },
  };
  if (room.zone === "room") {
    patch.hourlyRate = room.hourlyRate || room.singleRate || 0;
    patch.rateMode = room.rateMode || "single";
  } else {
    patch.hourlyRate = 0;
    patch.rateMode = null;
  }

  state.rooms = state.rooms.map(function (r) { return r.id === room.id ? Object.assign({}, r, patch) : r; });
  pushActivity_(state, "Reopened check #" + session.orderNumber + " (" + session.roomName + ") for correction — its prior revenue is removed from totals until it's checked out again.");
  return { ok: true, state: state };
}

// Pure diff computation for the Reopen Check Audit report: given the
// snapshot a room carried from bizReopenSession_ (the check as it
// stood BEFORE reopening) and the freshly-created session from this
// checkout (the check as it stands AFTER correction), produces the
// exact before/after/variance/item-change-log the CHECK_REOPEN_RESOLVED
// audit entry is built from. Kept standalone (no Apps Script globals
// touched) so it's testable in isolation from the doPost plumbing.
function computeReopenResolution_(reopenedFrom, newSession, timeSplitAdjustment) {
  const originalByKey = {};
  (reopenedFrom.originalOrders || []).forEach(function (o) { originalByKey[o.menuItemId || o.name] = o; });
  const newByKey = {};
  (newSession.orders || []).forEach(function (o) { newByKey[o.menuItemId || o.name] = o; });

  const changes = [];
  Object.keys(newByKey).forEach(function (key) {
    const now_ = newByKey[key], was = originalByKey[key];
    if (!was) changes.push(now_.qty + "x " + now_.name + " added");
    else if (now_.qty !== was.qty) changes.push(now_.name + " qty " + was.qty + " → " + now_.qty);
  });
  Object.keys(originalByKey).forEach(function (key) {
    if (!newByKey[key]) changes.push(originalByKey[key].qty + "x " + originalByKey[key].name + " removed");
  });
  if (timeSplitAdjustment) changes.push("time billing adjusted");

  const variance = newSession.total - reopenedFrom.originalTotal;
  return {
    before: {
      sessionId: reopenedFrom.originalSessionId, orderNumber: reopenedFrom.originalOrderNumber,
      total: reopenedFrom.originalTotal, orders: reopenedFrom.originalOrders,
      reopenedBy: reopenedFrom.reopenedBy, reopenedAt: reopenedFrom.reopenedAt,
    },
    after: {
      sessionId: newSession.id, orderNumber: newSession.orderNumber, total: newSession.total,
      orders: newSession.orders, variance: variance, changes: changes,
    },
  };
}

// Flexible Time Extension/Reduction — either add a fixed increment
// (+15/+30/+60 min quick buttons), set a new target total duration, or
// (admin only) reduce time via a custom range. See the isAdmin gate
// below for the reduction-specific restriction.
function bizExtendRoomTime_(state, roomId, deltaSec, isAdmin) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state };
  if (room.zone !== "room") return { ok: false, error: "Time extension only applies to timed rooms", state: state };
  if (room.status !== "active") return { ok: false, error: "Room is not active", state: state };
  const delta = Math.round(Number(deltaSec) || 0);
  if (delta === 0) return { ok: false, error: "Enter a non-zero amount of time.", state: state };
  // Reducing time is a real under-billing risk if a cashier could do
  // it unsupervised — same reasoning as every other admin-gated
  // correction in this app. Cashiers can still add time as before.
  if (delta < 0 && !isAdmin) return { ok: false, error: "Only an admin can reduce time — ask an admin to make this correction.", state: state };
  if (delta < 0) {
    const currentElapsed = effectiveDurationSec_(room, Date.now());
    if (currentElapsed + delta < 0) {
      return { ok: false, error: "Can't reduce by that much — the session has only run " + Math.round(currentElapsed / 60) + " min so far.", state: state };
    }
  }

  state.rooms = state.rooms.map((r) =>
    r.id === roomId ? Object.assign({}, r, { timeAdjustmentSec: (r.timeAdjustmentSec || 0) + delta }) : r
  );
  const mins = Math.round(Math.abs(delta) / 60);
  pushActivity_(state, room.name + " time " + (delta > 0 ? "extended by +" : "reduced by -") + mins + " min" + (mins === 1 ? "" : "s"));
  return { ok: true, state: state };
}

function bizPauseRoom_(state, roomId) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state };
  if (room.status !== "active") return { ok: false, error: "Room is not active", state: state };
  if (room.isPaused) return { ok: true, state: state };
  state.rooms = state.rooms.map((r) => (r.id === roomId ? Object.assign({}, r, { isPaused: true, pausedAt: Date.now() }) : r));
  pushActivity_(state, room.name + " session paused");
  return { ok: true, state: state };
}

function bizResumeRoom_(state, roomId) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Room not found", state: state };
  if (!room.isPaused) return { ok: true, state: state };
  const now = Date.now();
  const addedPause = room.pausedAt ? (now - room.pausedAt) / 1000 : 0;
  state.rooms = state.rooms.map((r) =>
    r.id === roomId ? Object.assign({}, r, { isPaused: false, pausedAt: null, pausedDurationSec: (r.pausedDurationSec || 0) + addedPause }) : r
  );
  pushActivity_(state, room.name + " session resumed");
  return { ok: true, state: state };
}

// Settles everything currently sitting on the Wasted/Marketing virtual
// table: deducts real inventory (so stock counts stay accurate) but posts
// the cost as a Marketing/Waste Expense — NEVER as revenue, NEVER creates
// a Session, NEVER touches Expected Drawer Cash. Used for remakes,
// complaints, and complimentary hospitality items.
const WASTE_MARKETING_REASONS = {
  remakeWrongOrder: "Remake — Wrong Order",
  remakeComplaint: "Remake — Customer Complaint",
  complimentary: "Complimentary / VIP Hospitality",
  spilledDamaged: "Spilled / Damaged",
  marketingPromo: "Marketing / Promotional Giveaway",
  other: "Other",
};

// Ingredients were already consumed FIFO the moment each item was
// added to this room (bizAddOrder_ runs for every room, the waste
// table included) -- NOT re-consumed here. cogs is read straight off
// room.cogsAccrued, the running total already kept in exact sync with
// that consumption, exactly like a normal checkout (bizEndRoomCheckout_)
// or staff order (bizEndRoomAsStaffOrder_) does. Re-consuming here on
// top of that was a real double-deduction bug: it silently halved
// stock for every wasted/comped item (once correctly at order time,
// once again -- incorrectly -- at logging time).
function bizLogWasteMarketing_(state, batches, roomId, reason, note) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room || room.zone !== "waste") return { ok: false, error: "This is only for the Wasted/Marketing table", state: state };
  if (room.orders.length === 0) return { ok: false, error: "Nothing on the Wasted/Marketing table to log", state: state };
  if (!WASTE_MARKETING_REASONS[reason]) return { ok: false, error: "Select a reason for this waste/marketing entry.", state: state };

  let retailValue = 0;
  const loggedItems = room.orders.slice();
  loggedItems.forEach((line) => { retailValue += line.qty * line.price; });
  const cogs = room.cogsAccrued || 0;

  state.rooms = state.rooms.map((r) => (r.id === roomId ? Object.assign({}, r, { orders: [], cogsAccrued: 0 }) : r));
  pushActivity_(state, "Logged " + loggedItems.length + " item(s) as Wasted/Marketing (" + WASTE_MARKETING_REASONS[reason] + ") — " + cogs.toFixed(2) + " EGP" + " ingredient cost");
  return {
    ok: true, state: state, touchedBatchIds: [],
    cogs: cogs, retailValue: retailValue, items: loggedItems, reason: reason, reasonLabel: WASTE_MARKETING_REASONS[reason], note: note || "",
  };
}

function computeDiscount_(base, type, value) {
  const v = Number(value) || 0;
  if (!type || v <= 0) return 0;
  const amt = type === "percent" ? base * (v / 100) : v;
  return Math.round(Math.max(0, Math.min(amt, base)) * 100) / 100;
}

function bizEndRoom_(state, batches, roomId, splitBill, paymentMethod, cashAmountInput, secondaryAmountInput, frozenAt, discountInput, timeSplitOverride) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room || room.status !== "active" || !room.startedAt) return { session: null, state: state, touchedBatchIds: [], error: null };
  // If the client froze the moment "End Order" was clicked, honor that
  // instead of Date.now() — otherwise the customer would keep accruing
  // time charges for however long the cashier takes to fill in payment
  // details. Clamp to a sane range (can't be before the room started or
  // in the future) so a bad/stale value can't be exploited either way.
  const now = Date.now();
  const endedAt = (typeof frozenAt === "number" && frozenAt >= room.startedAt && frozenAt <= now) ? frozenAt : now;
  const durationSec = Math.max(1, Math.floor(effectiveDurationSec_(room, endedAt)));
  const systemTimeCost = computeTimeCost_(room, durationSec);

  // Retroactive Single/Multi billing-split correction — distinct from
  // rateSegments (which only ever records a live, forward-looking mode
  // switch as it happens). This lets an admin fix a session that was
  // mistakenly run entirely under one mode by manually specifying how
  // the ALREADY-ELAPSED time should actually be billed, after the
  // fact. Only ever changes what this one checkout charges — never
  // touches room.rateSegments or any other room's state.
  let timeCost = systemTimeCost;
  let timeSplitAdjustment = null;
  if (timeSplitOverride) {
    const singleHours = (Number(timeSplitOverride.singleHours) || 0) + (Number(timeSplitOverride.singleMinutes) || 0) / 60;
    const multiHours = (Number(timeSplitOverride.multiHours) || 0) + (Number(timeSplitOverride.multiMinutes) || 0) / 60;
    if (singleHours < 0 || multiHours < 0) return { session: null, state: state, touchedBatchIds: [], error: "Time split values can't be negative." };
    timeCost = singleHours * room.singleRate + multiHours * room.multiRate;
    timeSplitAdjustment = {
      originalTimeCost: systemTimeCost, adjustedTimeCost: timeCost,
      singleHours: Number(timeSplitOverride.singleHours) || 0, singleMinutes: Number(timeSplitOverride.singleMinutes) || 0,
      multiHours: Number(timeSplitOverride.multiHours) || 0, multiMinutes: Number(timeSplitOverride.multiMinutes) || 0,
      singleRate: room.singleRate, multiRate: room.multiRate,
    };
  }

  const ordersCost = room.orders.reduce((a, o) => a + o.qty * o.price, 0);
  const preDiscountTotal = timeCost + ordersCost;

  // Two independent, cashier-entered discounts (Time / Orders), each
  // fixed-EGP or percent, computed HERE from raw type+value — never from
  // a client-computed amount (same reasoning as the setAbsoluteStock
  // fix: the server must always be the one doing the math). When
  // neither is entered, Owner Tables keep their existing automatic 25%
  // discount unchanged — manual entry takes precedence when given.
  const di = discountInput || {};
  const hasManualDiscount = (Number(di.timeDiscountValue) || 0) > 0 || (Number(di.ordersDiscountValue) || 0) > 0;
  let timeDiscountAmount = 0, timeDiscountLabel = null, ordersDiscountAmount = 0, ordersDiscountLabel = null, discountAmount = 0, discountLabel = null;
  if (hasManualDiscount) {
    timeDiscountAmount = computeDiscount_(timeCost, di.timeDiscountType, di.timeDiscountValue);
    timeDiscountLabel = timeDiscountAmount > 0 ? "Time Discount" + (di.timeDiscountType === "percent" ? " (" + di.timeDiscountValue + "%)" : "") : null;
    ordersDiscountAmount = computeDiscount_(ordersCost, di.ordersDiscountType, di.ordersDiscountValue);
    ordersDiscountLabel = ordersDiscountAmount > 0 ? "Orders Discount" + (di.ordersDiscountType === "percent" ? " (" + di.ordersDiscountValue + "%)" : "") : null;
    discountAmount = timeDiscountAmount + ordersDiscountAmount;
    discountLabel = [timeDiscountLabel, ordersDiscountLabel].filter(Boolean).join(" + ") || null;
  } else if (room.isOwnerTable) {
    discountAmount = Math.round(preDiscountTotal * 0.25 * 100) / 100;
    discountLabel = "Owner Discount (25%)";
  }
  // 14% VAT on top of the discounted check: Subtotal + VAT = Grand Total.
  const vat = vatBreakdown_(preDiscountTotal - discountAmount);
  const subtotal = vat.subtotal;
  const vatAmount = vat.vatAmount;
  const total = vat.total;

  const method = PAYMENT_METHODS.indexOf(paymentMethod) === -1 ? "cash" : paymentMethod;
  let cashAmount = 0, visaAmount = 0, instapayAmount = 0;
  if (method === "cash") {
    cashAmount = total;
  } else if (method === "visa") {
    visaAmount = total;
  } else {
    // Mixed: cash + (visa or instapay). Server-side safety guard — the
    // split MUST sum to exactly the ticket total, or checkout is refused.
    const c = Number(cashAmountInput) || 0;
    const s = Number(secondaryAmountInput) || 0;
    if (s > total + 0.01) {
      return {
        session: null, state: state, touchedBatchIds: [],
        error: (method === "mixed_cash_visa" ? "Visa" : "InstaPay") + " amount (" + s.toFixed(2) + " EGP" + ") can't exceed the ticket total (" + total.toFixed(2) + " EGP" + ").",
      };
    }
    if (Math.abs(c + s - total) > 0.01) {
      return {
        session: null, state: state, touchedBatchIds: [],
        error: "Cash + " + (method === "mixed_cash_visa" ? "Visa" : "InstaPay") + " must equal the ticket total (" +
          total.toFixed(2) + " EGP). You entered " + (c + s).toFixed(2) + " EGP.",
      };
    }
    cashAmount = c;
    if (method === "mixed_cash_visa") visaAmount = s; else instapayAmount = s;
  }

  // Ingredients were already consumed as each order line was added (or
  // increased) — NOT re-consumed here. cogsAccrued is the running total
  // built up across every add/increase/decrease on this room, kept in
  // exact sync with the actual FIFO consumption that already happened.
  const cogs = room.cogsAccrued || 0;
  const touchedBatchIds = [];

  state.orderCounter = (state.orderCounter || 0) + 1;
  const session = {
    id: "sess-" + endedAt,
    orderNumber: state.orderCounter,
    roomId: room.id,
    roomName: room.name,
    startedAt: room.startedAt,
    endedAt: endedAt,
    durationSec: durationSec,
    timeCost: timeCost,
    orders: room.orders,
    ordersCost: ordersCost,
    total: total,
    subtotal: subtotal,
    vatAmount: vatAmount,
    vatRate: vat.vatRate,
    cogs: cogs,
    discountAmount: discountAmount,
    discountLabel: discountLabel,
    timeDiscountAmount: timeDiscountAmount,
    timeDiscountLabel: timeDiscountLabel,
    ordersDiscountAmount: ordersDiscountAmount,
    ordersDiscountLabel: ordersDiscountLabel,
    splitBill: !!splitBill,
    paymentMethod: method,
    cashAmount: cashAmount,
    visaAmount: visaAmount,
    instapayAmount: instapayAmount,
    shiftId: state.activeShiftId || null,
    rateSegments: (room.rateSegments || []).concat(
      room.rateMode ? [{ rateMode: room.rateMode, hourlyRate: room.hourlyRate, durationSec: currentSegmentElapsedSec_(room, durationSec) }] : []
    ),
  };
  state.rooms = state.rooms.map((r) =>
    r.id === roomId ? Object.assign({}, r, { status: "available", isBirthday: false, startedAt: null, orders: [], cogsAccrued: 0, reopenedFrom: null }) : r
  );
  // NOTE: the session is NOT added to state.sessions here anymore — it's
  // persisted directly to the dedicated Sessions sheet by the "endRoom"
  // doPost handler (appendSessionRow_), since sessions no longer live in
  // this blob at all (see getState_/setState_ for why).
  const paymentLabel = method === "mixed_cash_visa" ? "Cash " + cashAmount.toFixed(2) + " EGP" + " + Visa " + visaAmount.toFixed(2) + " EGP"
    : method === "mixed_cash_instapay" ? "Cash " + cashAmount.toFixed(2) + " EGP" + " + InstaPay " + instapayAmount.toFixed(2) + " EGP"
    : method;
  pushActivity_(state, room.name + " checked out - " + total.toFixed(2) + " EGP" + " collected (" + paymentLabel + ")");
  return { session: session, state: state, touchedBatchIds: Array.from(new Set(touchedBatchIds)), error: null, timeSplitAdjustment: timeSplitAdjustment };
}

// Closes a room/table as a Staff Order instead of a paid checkout. See
// the local server's identical function for the full reasoning —
// deliberately does NOT create a Session, and reuses room.cogsAccrued
// rather than re-consuming stock that was already deducted as each
// order line was added.
function bizEndRoomAsStaffOrder_(state, roomId, staffName, frozenAt) {
  const room = state.rooms.find(function (r) { return r.id === roomId; });
  if (!room || room.status !== "active") return { ok: false, error: "Room is not active", state: state };
  const trimmedName = (staffName || "").trim();
  if (!trimmedName) return { ok: false, error: "Staff member name is required", state: state };

  const now = Date.now();
  const endedAt = (typeof frozenAt === "number" && room.startedAt && frozenAt >= room.startedAt && frozenAt <= now) ? frozenAt : now;
  const durationSec = room.startedAt ? Math.max(1, Math.floor(effectiveDurationSec_(room, endedAt))) : 0;
  const timeCost = room.startedAt ? computeTimeCost_(room, durationSec) : 0;
  const ordersCost = room.orders.reduce(function (a, o) { return a + o.qty * o.price; }, 0);
  const totalAmount = timeCost + ordersCost;

  const orderLines = room.orders.slice();
  if (timeCost > 0) {
    orderLines.push({ menuItemId: "room-time", name: "Room Time (" + Math.round(durationSec / 60) + " min)", qty: 1, price: timeCost });
  }
  if (orderLines.length === 0) return { ok: false, error: "Nothing to log — this room/table has no orders or time charge yet.", state: state };

  const cogs = room.cogsAccrued || 0;
  const staffOrder = {
    id: "staff-" + now + "-" + Math.random().toString(36).slice(2, 7), ts: now, staffName: trimmedName,
    items: orderLines, totalAmount: totalAmount, cogs: cogs, processedBy: null, shiftId: state.activeShiftId || null,
  };

  state.rooms = state.rooms.map(function (r) {
    return r.id === roomId ? Object.assign({}, r, {
      status: "available", isBirthday: false, startedAt: null, orders: [], cogsAccrued: 0, rateSegments: [], timeAdjustmentSec: 0,
      isPaused: false, pausedAt: null, pausedDurationSec: 0, transferredFrom: null, reopenedFrom: null,
    }) : r;
  });
  pushActivity_(state, room.name + " closed as Staff Order for " + trimmedName + " — " + totalAmount.toFixed(2) + " EGP (excluded from revenue)");
  return { ok: true, state: state, staffOrder: staffOrder };
}

function bizSetActualCash_(state, n) {
  state.actualCashInput = n;
  return state;
}

// ---------- Cross-Zone Transfer (Room -> Lounge Table) ----------
// Freezes the room's time charge as of THIS exact second (it does not
// keep running once the customer leaves the physical room), folds it in
// as a line item on the target table, merges over any remaining orders,
// and frees the room for the next customer. Works in ANY direction between
// rooms and lounge tables:
//  - Room source: timer stops, elapsed charge freezes as a line item.
//  - Lounge source: no timer, orders just migrate as-is.
//  - Room target: must start fresh (can't merge into an already-active
//    room), and requires a Single/Multi rate selection to start its timer.
//  - Lounge target: no rate needed, can merge into an available OR
//    already-active table.
function bizTransferZone_(state, sourceId, targetId, rateMode) {
  const source = state.rooms.find((r) => r.id === sourceId);
  if (!source) return { ok: false, error: "Source not found", state: state };
  if (source.zone === "split") return { ok: false, error: "Cannot transfer a split invoice — check it out independently instead.", state: state };
  if (source.status !== "active") return { ok: false, error: "Source is not active", state: state };
  const target = state.rooms.find((r) => r.id === targetId);
  if (!target) return { ok: false, error: "Target not found", state: state };
  if (target.id === source.id) return { ok: false, error: "Source and target must be different", state: state };
  if (target.zone === "split") return { ok: false, error: "Cannot transfer into a split invoice", state: state };
  const targetAlreadyActive = target.status === "active";
  if (target.zone === "room" && !targetAlreadyActive && rateMode !== "single" && rateMode !== "multi") {
    return { ok: false, error: "Select a Single or Multi rate to start " + target.name, state: state };
  }

  const now = Date.now();
  let durationSec = 0;
  let roomCharge = 0;
  if (source.zone === "room" && source.startedAt) {
    durationSec = Math.max(1, Math.floor(effectiveDurationSec_(source, now)));
    roomCharge = computeTimeCost_(source, durationSec);
  }

  state.rooms = state.rooms.map((r) => {
    if (r.id === sourceId) {
      return Object.assign({}, r, {
        status: "available", isBirthday: false, startedAt: null, orders: [],
        hourlyRate: 0, rateMode: r.zone === "room" ? null : r.rateMode,
        isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0, rateSegments: [], transferredFrom: null,
      });
    }
    if (r.id === targetId) {
      let orders = r.orders.slice();
      if (roomCharge > 0) {
        orders = orders.concat([{
          menuItemId: "transfer-charge-" + source.id + "-" + now,
          name: "Room Charge (" + source.name + ")",
          qty: 1, price: roomCharge,
        }]);
      }
      source.orders.forEach((o) => {
        const existing = orders.find((x) => x.menuItemId === o.menuItemId);
        orders = existing
          ? orders.map((x) => (x.menuItemId === o.menuItemId ? Object.assign({}, x, { qty: x.qty + o.qty }) : x))
          : orders.concat([o]);
      });
      const patch = { orders: orders, transferredFrom: source.name };
      if (r.zone === "room") {
        if (targetAlreadyActive) {
          // Merging into a room that's already running its own timer —
          // that timer, rate, its own pause state, and any frozen
          // segments continue completely untouched. Only the orders
          // and a frozen charge for the SOURCE's time get folded in.
        } else {
          const rate = rateMode === "single" ? r.singleRate : r.multiRate;
          // Starting the target fresh — see the local server's
          // identical fix for why this must reset pause/adjustment
          // leftovers from whatever session last ran in this room.
          Object.assign(patch, {
            status: "active", startedAt: now, hourlyRate: rate, rateMode: rateMode, rateSegments: [],
            isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
          });
        }
      } else {
        Object.assign(patch, { status: "active", startedAt: r.startedAt || now });
      }
      return Object.assign({}, r, patch);
    }
    return r;
  });

  pushActivity_(
    state,
    source.name + " transferred to " + target.name +
      (roomCharge > 0 ? " (" + roomCharge.toFixed(2) + " EGP" + " room charge)" : "") +
      (target.zone === "room" ? (targetAlreadyActive ? " — merged into its running session" : " — started " + rateMode) : ""),
  );
  return {
    ok: true, state: state, roomCharge: roomCharge, roomName: source.name, tableName: target.name,
    durationSec: durationSec, targetZone: target.zone,
  };
}

// In-Place Bill Splitting: takes a partial payment against an active
// room/table's CURRENT live bill — either specific {menuItemId, qty} lines,
// or a raw custom EGP amount not tied to any item — and settles it as its
// own completed Session (own receipt, own payment method, own COGS/ledger
// entry) immediately. Nothing new appears on the dashboard: the source
// keeps its same id, same timer (if a room), same zone. Only its live
// order list shrinks by whatever was just paid for.
function bizSplitBill_(state, batches, roomId, mode, items, customAmount, paymentMethod, cashAmountInput, secondaryAmountInput, discountInput) {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return { ok: false, error: "Table/Room not found", state: state };
  if (room.status !== "active") return { ok: false, error: "Table/Room is not active", state: state };

  const method = PAYMENT_METHODS.indexOf(paymentMethod) === -1 ? "cash" : paymentMethod;
  let splitOrders = [];
  let splitTotal = 0;
  let cogs = 0;
  const touchedBatchIds = [];

  if (mode === "items") {
    if (!items || items.length === 0) return { ok: false, error: "No items selected to split", state: state };
    for (const req of items) {
      const line = room.orders.find((o) => o.menuItemId === req.menuItemId);
      if (!line || line.qty < req.qty || req.qty <= 0) {
        return { ok: false, error: "Invalid item/qty to split", state: state };
      }
    }
    items.forEach((req) => {
      const line = room.orders.find((o) => o.menuItemId === req.menuItemId);
      splitOrders.push(Object.assign({}, line, { qty: req.qty }));
      splitTotal += req.qty * line.price;
      // Ingredients were already consumed when this item was originally
      // ordered — NOT consumed again here. Compute what portion of the
      // room's already-accrued cost belongs to what's being split off,
      // so it can be carved out of cogsAccrued rather than double-
      // counted when the rest of the room eventually checks out.
      const menuItem = state.menu.find((m) => m.id === req.menuItemId);
      if (menuItem) {
        menuItem.ingredients.forEach((ing) => {
          const ingQty = ing.qty * req.qty;
          const matBatches = batches.filter(function (b) { return b.materialId === ing.stockId; });
          const newest = matBatches.reduce(function (a, b) { return (!a || b.purchasedAt > a.purchasedAt) ? b : a; }, null);
          const unitCost = newest ? newest.unitCost : 0;
          cogs += ingQty * unitCost;
        });
      }
    });
    // Deduct the paid quantities from the table's live order — this alone
    // is what lowers its remaining balance, no separate field needed.
    state.rooms = state.rooms.map((r) => {
      if (r.id !== roomId) return r;
      const orders = r.orders.map((o) => {
        const ex = items.find((i) => i.menuItemId === o.menuItemId);
        if (!ex) return o;
        const newQty = o.qty - ex.qty;
        return newQty <= 0 ? null : Object.assign({}, o, { qty: newQty });
      }).filter((o) => o !== null);
      return Object.assign({}, r, { orders: orders, cogsAccrued: (r.cogsAccrued || 0) - cogs });
    });
  } else if (mode === "amount") {
    const amt = Number(customAmount) || 0;
    if (amt <= 0) return { ok: false, error: "Enter a valid split amount", state: state };
    const durationSec = room.startedAt ? Math.max(1, Math.floor(effectiveDurationSec_(room, Date.now()))) : 0;
    const timeCostNow = room.hourlyRate ? computeTimeCost_(room, durationSec) : 0;
    const ordersCostNow = room.orders.reduce((a, o) => a + o.qty * o.price, 0);
    const currentTotal = timeCostNow + ordersCostNow;
    if (amt > currentTotal + 0.01) {
      return { ok: false, error: "Split amount (" + amt.toFixed(2) + " EGP" + ") exceeds the remaining balance (" + currentTotal.toFixed(2) + " EGP" + ")", state: state };
    }
    splitTotal = amt;
    splitOrders = [{ menuItemId: "partial-payment", name: "Partial Payment", qty: 1, price: amt }];
    // A negative synthetic credit line is what actually lowers the table's
    // displayed/eventual total for an amount not tied to specific items —
    // the exact same pattern already used for the frozen room-transfer
    // charge, just negative.
    state.rooms = state.rooms.map((r) =>
      r.id === roomId
        ? Object.assign({}, r, { orders: r.orders.concat([{ menuItemId: "split-credit-" + Date.now(), name: "Partial Payment Applied", qty: 1, price: -amt }]) })
        : r
    );
  } else {
    return { ok: false, error: "Invalid split mode", state: state };
  }

  // Owners Tables get the same automatic 25% discount on split sub-bills
  // as a full checkout — itemized on the split receipt too. A manually
  // entered discount takes precedence when given, same rule as checkout.
  const preDiscountSplitTotal = splitTotal;
  const manualDiscountValue = Number(discountInput && discountInput.discountValue) || 0;
  let discountAmount, discountLabel;
  if (manualDiscountValue > 0) {
    discountAmount = computeDiscount_(preDiscountSplitTotal, discountInput.discountType, discountInput.discountValue);
    discountLabel = "Discount" + (discountInput.discountType === "percent" ? " (" + discountInput.discountValue + "%)" : "");
  } else if (room.isOwnerTable) {
    discountAmount = Math.round(preDiscountSplitTotal * 0.25 * 100) / 100;
    discountLabel = "Owner Discount (25%)";
  } else {
    discountAmount = 0;
    discountLabel = null;
  }
  // 14% VAT on top of this sub-bill: Subtotal + VAT = Grand Total.
  const splitVat = vatBreakdown_(preDiscountSplitTotal - discountAmount);
  splitTotal = splitVat.total;

  let cashAmount = 0, visaAmount = 0, instapayAmount = 0;
  if (method === "cash") {
    cashAmount = splitTotal;
  } else if (method === "visa") {
    visaAmount = splitTotal;
  } else {
    const c = Number(cashAmountInput) || 0;
    const s = Number(secondaryAmountInput) || 0;
    if (s > splitTotal + 0.01) {
      return {
        ok: false,
        error: (method === "mixed_cash_visa" ? "Visa" : "InstaPay") + " amount (" + s.toFixed(2) + " EGP" + ") can't exceed the sub-bill total (" + splitTotal.toFixed(2) + " EGP" + ").",
        state: state,
      };
    }
    if (Math.abs(c + s - splitTotal) > 0.01) {
      return {
        ok: false,
        error: "Cash + " + (method === "mixed_cash_visa" ? "Visa" : "InstaPay") + " must equal the split total (" + splitTotal.toFixed(2) + " EGP" + ").",
        state: state,
      };
    }
    cashAmount = c;
    if (method === "mixed_cash_visa") visaAmount = s; else instapayAmount = s;
  }

  const now = Date.now();
  state.orderCounter = (state.orderCounter || 0) + 1;
  const splitSession = {
    id: "split-" + now,
    orderNumber: state.orderCounter,
    roomId: room.id,
    roomName: room.name + " (Split)",
    startedAt: now,
    endedAt: now,
    durationSec: 0,
    timeCost: 0,
    orders: splitOrders,
    ordersCost: preDiscountSplitTotal,
    total: splitTotal,
    subtotal: splitVat.subtotal,
    vatAmount: splitVat.vatAmount,
    vatRate: splitVat.vatRate,
    cogs: cogs,
    discountAmount: discountAmount,
    discountLabel: discountLabel,
    splitBill: true,
    paymentMethod: method,
    cashAmount: cashAmount,
    visaAmount: visaAmount,
    instapayAmount: instapayAmount,
    shiftId: state.activeShiftId || null,
  };

  pushActivity_(state, "Split payment of " + splitTotal.toFixed(2) + " EGP" + " taken on " + room.name + " (" + method + ")");
  return { ok: true, state: state, touchedBatchIds: Array.from(new Set(touchedBatchIds)), splitSession: splitSession };
}

// ---------- Void workflow ----------

// Actually executes a void: reduces (or removes) the qty on the room's LIVE
// order, and — if the reason requires it — consumes ingredients via FIFO
// right now, since they were physically used making the item. Returns the
// touched batch ids so only those get written back.
// Ingredients are now consumed the moment an order is placed (not at
// checkout), so by the time a void happens, they're ALREADY gone from
// stock either way. What differs by reason is whether to RESTORE that
// stock: wrongInput means it was caught before anything was actually
// made, so the ingredients were never really used — give them back.
// The other three reasons mean the item genuinely was made — stock
// correctly stays consumed, same net effect as before just reached by
// not restoring rather than by consuming now. The waste report still
// needs the cost figure for those reasons even without touching
// batches, computed the same way as everywhere else.
function applyVoid_(state, batches, req) {
  const room = state.rooms.find((r) => r.id === req.roomId);
  if (!room) return { ok: false, error: "Room not found", state: state, touchedBatchIds: [], newBatches: [] };
  const line = room.orders.find((o) => o.menuItemId === req.menuItemId);
  if (!line || line.qty < req.qty) {
    return { ok: false, error: "Item is no longer on the order as requested (checked out or already modified)", state: state, touchedBatchIds: [], newBatches: [] };
  }

  const reasonCfg = VOID_REASONS[req.reason];
  let cogsDelta = 0;
  let reportedWasteCost = 0;
  const touchedBatchIds = [];
  const newBatches = [];
  const item = state.menu.find((m) => m.id === req.menuItemId);
  if (reasonCfg && !reasonCfg.deductsInventory) {
    if (item) {
      const now = Date.now();
      item.ingredients.forEach(function (ing) {
        const ingQty = ing.qty * req.qty;
        const matBatches = batches.filter(function (b) { return b.materialId === ing.stockId; });
        const newest = matBatches.reduce(function (a, b) { return (!a || b.purchasedAt > a.purchasedAt) ? b : a; }, null);
        const unitCost = newest ? newest.unitCost : 0;
        const res = restoreFifo_(batches, ing.stockId, ingQty, unitCost, now, "voidRestore");
        cogsDelta -= ingQty * unitCost;
        if (res.newBatch) newBatches.push(res.newBatch);
      });
    }
  } else if (reasonCfg && reasonCfg.deductsInventory && item) {
    item.ingredients.forEach(function (ing) {
      const ingQty = ing.qty * req.qty;
      const matBatches = batches.filter(function (b) { return b.materialId === ing.stockId; });
      const newest = matBatches.reduce(function (a, b) { return (!a || b.purchasedAt > a.purchasedAt) ? b : a; }, null);
      const unitCost = newest ? newest.unitCost : 0;
      reportedWasteCost += ingQty * unitCost;
    });
  }

  state.rooms = state.rooms.map((r) => {
    if (r.id !== req.roomId) return r;
    const newQty = line.qty - req.qty;
    const orders = newQty <= 0
      ? r.orders.filter((o) => o.menuItemId !== req.menuItemId)
      : r.orders.map((o) => (o.menuItemId === req.menuItemId ? Object.assign({}, o, { qty: newQty }) : o));
    return Object.assign({}, r, { orders: orders, cogsAccrued: (r.cogsAccrued || 0) + cogsDelta });
  });

  pushActivity_(state, "VOID (" + (reasonCfg ? reasonCfg.label : req.reason) + "): " + req.qty + "x " + req.itemName + " — " + room.name);
  return { ok: true, state: state, cogs: reportedWasteCost > 0 ? reportedWasteCost : -cogsDelta, touchedBatchIds: Array.from(new Set(touchedBatchIds)), newBatches: newBatches };
}

function writeBatchesBack_(batches, touchedBatchIds) {
  touchedBatchIds.forEach(function (id) {
    const b = batches.find(function (x) { return x.id === id; });
    if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
  });
}

function pendingVoidCountForShift_(shiftId) {
  if (!shiftId) return 0;
  return readObjects_("VoidRequests").filter((v) => v.shiftId === shiftId && v.status === "pending").length;
}

// ---------- Shifts ----------

function bizOpenShift_(state, username, openingBalance, lat, lng) {
  if (state.activeShiftId) return { ok: false, error: "A shift is already open", state: state };
  const now = Date.now();
  // 24/7 Business Day: auto-open one the moment the first shift of a fresh
  // period starts, if none is currently open. Stays open across any number
  // of shifts — including straight through midnight — until someone
  // explicitly closes it via Close Business Day.
  if (!state.businessDayId) {
    const bdId = "bday-" + now;
    appendObject_("BusinessDays", {
      id: bdId, label: businessDayLabelForTs_(now), openedAt: now, closedAt: null,
      totalRevenue: 0, totalCash: 0, totalVisa: 0, totalInstapay: 0, totalExpenses: 0, netProfit: 0,
      shiftCount: 0, closedBy: null,
    });
    state.businessDayId = bdId;
    pushActivity_(state, "New business day opened (" + businessDayLabelForTs_(now) + ")");
  }
  const id = "shift-" + now;
  const shift = {
    id: id,
    cashierUsername: username,
    openedAt: now,
    closedAt: null,
    openingBalance: openingBalance || 0,
    closingActualCash: null,
    expectedCash: null,
    discrepancy: null,
    forced: false,
    openedLat: typeof lat === "number" ? lat : null,
    openedLng: typeof lng === "number" ? lng : null,
    closedLat: null,
    closedLng: null,
    businessDayId: state.businessDayId,
    kotCounter: 0,
  };
  appendObject_("Shifts", shift);
  state.activeShiftId = id;
  state.actualCashInput = 0;
  pushActivity_(state, username + " opened a shift (opening balance " + (openingBalance || 0).toFixed(2) + " EGP)");
  return { ok: true, state: state };
}

// Finds every completed session and every drawer expense that was
// recorded with no shift attached at all (shiftId null/undefined) --
// this can only happen when a checkout or expense was submitted while
// no shift was open. Cashiers can never reach any POS screen without
// an active shift (the Gatekeeper blocks them), but an admin is
// exempt from that check, so this is a real, if narrow, gap: an admin
// checking out a room with no shift open leaves that revenue
// permanently excluded from every shift-scoped total forever, since
// nothing else ever revisits it. Read-only — never mutates anything.
function bizFindOrphanedSessions_(sessions, ledger) {
  const orphanedSessions = sessions.filter(function (s) { return !s.shiftId; });
  const orphanedExpenses = ledger.filter(function (l) { return !l.shiftId && l.direction === "outflow" && l.paidFromDrawer && l.status === "approved"; });
  const sessionsTotal = orphanedSessions.reduce(function (a, s) { return a + (Number(s.total) || 0); }, 0);
  const expensesTotal = orphanedExpenses.reduce(function (a, l) { return a + (Number(l.amount) || 0); }, 0);
  return { orphanedSessions: orphanedSessions, orphanedExpenses: orphanedExpenses, sessionsTotal: sessionsTotal, expensesTotal: expensesTotal, count: orphanedSessions.length + orphanedExpenses.length };
}

// Actually reassigns every orphaned session/expense found above to the
// given shift. Idempotent — running it again with nothing orphaned
// left just does nothing rather than erroring.
function bizAttachOrphanedToShift_(sessions, ledger, targetShiftId) {
  const found = bizFindOrphanedSessions_(sessions, ledger);
  found.orphanedSessions.forEach(function (s) { updateObjectById_("Sessions", s.id, { shiftId: targetShiftId }); });
  found.orphanedExpenses.forEach(function (l) { updateObjectById_("Ledger", l.id, { shiftId: targetShiftId }); });
  return found;
}

// This café's business day is defined in Africa/Cairo local time,
// regardless of this Apps Script project's own configured Script
// Timezone (File > Project Settings), which may not be set to Cairo at
// all. Reading new Date(ts).getFullYear()/getMonth()/getDate() uses
// THAT project timezone, not the café's -- if they disagree, the exact
// same timestamp can label itself onto the wrong calendar date, which
// is exactly what let morning expenses (7:50 AM-10:00 AM Cairo time)
// drift onto the wrong date. Utilities.formatDate takes an explicit
// IANA zone and handles Egypt's DST transitions automatically, so this
// is correct no matter how the project's own Script Timezone is set.
const CAFE_TIMEZONE = "Africa/Cairo";
function formatDateLabel_(ts) {
  return Utilities.formatDate(new Date(ts), CAFE_TIMEZONE, "yyyy-MM-dd");
}

// This café's real operating cycle runs 8:00 AM to 7:59:59 AM the next
// calendar day (with a 30-minute grace window before the nominal 8 AM
// cutoff), NOT calendar midnight to midnight -- mirrors
// businessDayBounds()/BUSINESS_DAY_START_HOUR in
// src/components/glitch/Reports.tsx exactly. Shifts the clock back by
// that same 7.5-hour window before reading off the calendar date, so a
// 2 AM timestamp correctly reports as still belonging to last night's
// business day rather than "today".
const BUSINESS_DAY_GRACE_MS = 8 * 3600000 - 30 * 60000;
function businessDayLabelForTs_(ts) {
  return formatDateLabel_(ts - BUSINESS_DAY_GRACE_MS);
}

// The correct business-day label for an expense: whenever it's tied
// to a shift (open or closed), that shift's OWN business day always
// wins -- recomputed fresh from the shift's openedAt via
// businessDayLabelForTs_, rather than re-deriving a label from the
// EXPENSE's own raw timestamp, which is exactly what let morning
// expenses drift onto the wrong calendar date. Deliberately NOT a
// lookup of the shift's stored BusinessDays.label: that label was
// fixed in stone the moment the business day opened, so any shift
// opened before this project's Cairo-timezone fix (formatDateLabel_
// used to read this project's own Script Timezone setting) is
// carrying a label computed by the OLD, buggy logic -- trusting it
// here would silently reintroduce the exact bug this was meant to fix
// for every shift that predates the fix. Recomputing from openedAt
// also keeps this in lockstep with Reports.tsx's own
// reportDayShiftIds, which buckets shifts by openedAt the same way,
// not by their stored label. Falls back to businessDayLabelForTs_(ts)
// only when there's no shift to anchor to at all.
function expenseDateForShift_(shiftId, ts) {
  if (shiftId) {
    const shift = readObjects_("Shifts").find(function (sh) { return sh.id === shiftId; });
    if (shift) return businessDayLabelForTs_(shift.openedAt);
  }
  return businessDayLabelForTs_(ts);
}

// The parsing-direction counterpart to formatDateLabel_ above: turns a
// plain "yyyy-MM-dd" date string an admin typed/picked (a Backdated
// Expense date, a Supplier Invoice date, an Advance date) into a real
// timestamp, anchored at NOON in Africa/Cairo rather than midnight.
//
// This fixes a real date-shifting bug: `new Date(dateStr + "T00:00:00")`
// (what this used to be -- see recordStaffAdvance_/submitPurchaseInvoice_
// in earlier versions of this file) parses that string as midnight in
// whatever timezone the CODE EXECUTING IT happens to be running in --
// the Apps Script project's own Script Timezone setting here, which has
// no guarantee of actually being Africa/Cairo (it's whatever was picked
// when the project was created). If that execution timezone sits even
// slightly behind Cairo, midnight Cairo gets computed as a UTC/local
// instant that still falls on the PREVIOUS calendar day -- e.g. "Sept
// 25" silently becoming "Sept 24 21:00:00". Utilities.parseDate takes an
// explicit IANA zone argument exactly like Utilities.formatDate does, so
// this is correct regardless of the script's own timezone setting.
// Anchoring at midday instead of midnight adds a second layer of safety
// on top of that: even a full day's worth of unexpected drift (a stale
// cache, a mis-set system clock, Egypt's DST transition day itself)
// would have to be completely implausible to push a noon instant across
// a calendar-day boundary when it's read back in Cairo time.
function cairoMiddayTimestamp_(dateStr) {
  return Utilities.parseDate(dateStr + " 12:00:00", CAFE_TIMEZONE, "yyyy-MM-dd HH:mm:ss").getTime();
}

// Accepts either a plain "yyyy-MM-dd" date string (the only form the
// frontend should send now -- see cairoMiddayTimestamp_ above) or a
// legacy numeric epoch ms (still accepted so an older client build, or
// a value already round-tripped through one, keeps working). Falls
// back to fallbackTs when input is missing/blank/unparseable.
function resolveDateInput_(input, fallbackTs) {
  if (input === undefined || input === null || input === "") return fallbackTs;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(input))) return cairoMiddayTimestamp_(String(input));
  const n = Number(input);
  return isNaN(n) ? fallbackTs : n;
}

// One-time data-repair tool, NOT part of normal expense submission (that
// path -- handleSubmitExpense_/handleSubmitPurchase_/backdated expenses --
// already calls expenseDateForShift_ correctly on every new entry). This
// exists because expenseDate is written ONCE at creation and never
// recomputed: any entry created before the Cairo-timezone fix shipped
// carries whatever (possibly wrong) label the OLD logic gave it, forever,
// since Reports.tsx trusts a stored expenseDate unconditionally. A
// month-end/overnight shift is exactly the case that old logic got wrong
// (see businessDayLabelForTs_ above), so this re-derives the correct
// label for existing rows using the SAME function current submissions
// use, and persists the correction. Only touches ledger types that are
// actually shift-business-day-dated in the first place -- never a
// supplier invoice (admin picks its own invoice date on purpose), a sale,
// a void/waste adjustment, a fixed monthly cost, or a settled supplier
// payment (all of those are intentionally NOT governed by
// expenseDateForShift_ semantics; see isOperationalExpense/
// isSettledSupplierPayment_ in Reports.tsx for why).
const SHIFT_DATED_LEDGER_TYPES_ = ["midShiftPurchase", "stockedBatch", "dailyFresh"];
function recomputeExpenseDate_(entry, shiftsById) {
  if (SHIFT_DATED_LEDGER_TYPES_.indexOf(entry.type) === -1) return entry.expenseDate || null;
  if (entry.shiftId) {
    const shift = shiftsById[entry.shiftId];
    if (shift) return businessDayLabelForTs_(shift.openedAt);
  }
  return businessDayLabelForTs_(entry.ts);
}

// Scoped to the calendar day, not the currently active shift — a
// Scoped to the ACTIVE SHIFT, not the calendar day — per explicit
// confirmed decision, a "Business Day" here is defined strictly by a
// shift's own lifecycle (open to close), completely ignoring calendar
// dates and midnight. See server/lib/reconciliation.js for the full
// reasoning.
function bizComputeShiftFinancials_(sessions, ledger, shiftId) {
  if (!shiftId) return { shiftId: null, totalRevenue: 0, vatTotal: 0, netSales: 0, expensesTotal: 0 };
  const shiftSessions = sessions.filter(function (s) { return s.shiftId === shiftId; });
  const totalRevenue = shiftSessions.reduce(function (a, s) { return a + (Number(s.total) || 0); }, 0);
  const vatTotal = Math.round(shiftSessions.reduce(function (a, s) { return a + (Number(s.vatAmount) || 0); }, 0) * 100) / 100;
  const netSales = Math.round((totalRevenue - vatTotal) * 100) / 100;
  const expensesTotal = ledger
    .filter(function (l) { return l.status === "approved" && l.paidFromDrawer && l.direction === "outflow" && l.shiftId === shiftId; })
    .reduce(function (a, l) { return a + (Number(l.amount) || 0); }, 0);
  return { shiftId: shiftId, totalRevenue: totalRevenue, vatTotal: vatTotal, netSales: netSales, expensesTotal: expensesTotal };
}

function bizBuildShiftReconciliation_(sessions, ledger, shiftId, actualCash, instapayTotal, visaTotal, recordedBy) {
  const financials = bizComputeShiftFinancials_(sessions, ledger, shiftId);
  const instapay = Number(instapayTotal) || 0;
  const visa = Number(visaTotal) || 0;
  const actual = Number(actualCash) || 0;

  // Per explicit confirmed business decision: Total Revenue minus the
  // manually entered Visa and InstaPay minus this shift's drawer
  // expenses — deliberately has no term for the shift's opening float,
  // confirmed and intentional.
  const expectedCash = financials.totalRevenue - visa - instapay - financials.expensesTotal;
  const now = Date.now();

  return {
    id: "shiftrecon-" + now,
    shiftId: shiftId,
    // Kept purely as a display label — the actual financial scoping
    // above uses shiftId, not this.
    dateLabel: formatDateLabel_(now),
    recordedAt: now,
    recordedBy: recordedBy,
    totalRevenue: financials.totalRevenue,
    vatTotal: financials.vatTotal,
    netSales: financials.netSales,
    instapayTotal: instapay,
    visaTotal: visa,
    expensesTotal: financials.expensesTotal,
    expectedCash: expectedCash,
    actualCash: actual,
    variance: actual - expectedCash,
  };
}

// Kitchen Order Ticket numbering: a clean sequential #001, #002... that
// resets to #001 at the start of every shift, instead of a random/hash
// number — makes it trivial for kitchen staff to notice a missed ticket.
function bizNextKotNumber_(shiftId) {
  const shifts = readObjects_("Shifts");
  const shift = shifts.find((s) => s.id === shiftId);
  if (!shift) return null;
  const next = (Number(shift.kotCounter) || 0) + 1;
  updateObjectById_("Shifts", shiftId, { kotCounter: next });
  return next;
}

// Expected Cash = Opening Balance + Cash Sales - Approved drawer-paid
// expenses logged against this shift. `forced` = true means this came
// from the admin emergency-reset path rather than a cashier's normal End
// Shift.
// Global End of Day: freezes and aggregates every shift, sale, and
// expense belonging to the currently open business day (which may span
// several shifts across midnight), commits the totals into BusinessDays,
// then clears businessDayId so the NEXT shift auto-opens a fresh one.
// Clears every DATA row from a sheet (keeps the header row intact) — used
// only by the Production Reset, never by normal business logic.
function clearSheetData_(sheetName) {
  const sheet = getSheet_(sheetName);
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow > 1 && lastCol > 0) {
    // clearContent() is dramatically faster than deleteRows() for large
    // sheets — deleteRows has to physically resize/reshuffle the sheet's
    // dimensions, which gets slower the more rows there are (exactly the
    // situation after months of accumulated Activity Logs). clearContent
    // just blanks the values in place, same end result for our purposes
    // since every read path here goes through readObjects_, which only
    // ever looks at actual populated rows.
    sheet.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  }
}

// Production Reset / Go-Live Data Wipe — Super Admin only, requires the
// admin to re-enter their OWN password as a safeguard against an
// unattended logged-in session triggering this by accident. Deletes every
// transactional/test record; explicitly PRESERVES configuration data
// (menu, room definitions, employee accounts, suppliers, recurring
// expense templates, raw material definitions, geofence settings).
function resetForProduction_(username, password) {
  const auth = login_(username, password);
  if (!auth.ok || auth.role !== "admin") {
    return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };
  }

  // Transactional / test data — WIPED.
  ["Sessions", "Shifts", "VoidRequests", "Ledger", "ActivityLogs", "StaffOrders", "StaffAllowanceUsage", "EventBookings", "RestockLog", "Batches", "BusinessDays"]
    .forEach(function (name) { clearSheetData_(name); });

  // Configuration — PRESERVED (RawMaterials, Suppliers, RecurringExpenses,
  // Accounts are simply never touched here).

  const state = getState_();
  state.rooms = state.rooms.map(function (r) {
    return Object.assign({}, r, {
      status: "available", isBirthday: false, startedAt: null, orders: [],
      isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
      hourlyRate: 0, rateMode: null, splitInvoiceNumber: null, transferredFrom: null,
    });
  });
  state.activeShiftId = null;
  state.businessDayId = null;
  state.actualCashInput = 0;
  state.activity = [];
  state.cashRecords = [];
  setState_(state);

  // This log entry is deliberately the FIRST thing written after the wipe —
  // proof the reset happened, permanently, even though everything before
  // it is gone.
  logActivity_({
    actorUsername: username, actorRole: "admin", actionType: "PRODUCTION_RESET",
    description: username + " performed a Go-Live Production Reset — all test orders, shifts, transactions, " +
      "and financial history were permanently deleted. Menu, room configuration, and employee accounts were preserved.",
  });

  return { ok: true, state: withStockView_(state) };
}

// More selective than resetForProduction_ above — that one wipes Ledger
// and Batches entirely (Ledger/Batches are treated as transactional
// history there). This one keeps them: RawMaterials, Batches,
// Suppliers, the full Ledger (both Expenses and Procurements),
// PurchaseInvoices/Items, SupplierPayments, and RecurringExpenses are
// all left untouched. Only genuinely test/transactional data — test
// sessions, shifts, void requests, activity logs, staff orders,
// restock log, business days, waste invoices, inventory snapshots —
// gets wiped.
function resetKeepingInventoryAndLedger_(username, password) {
  const auth = login_(username, password);
  if (!auth.ok || auth.role !== "admin") {
    return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };
  }

  ["Sessions", "Shifts", "VoidRequests", "ActivityLogs", "StaffOrders", "StaffAllowanceUsage", "EventBookings", "RestockLog", "BusinessDays", "WasteInvoices", "InventorySnapshots"]
    .forEach(function (name) { clearSheetData_(name); });

  const state = getState_();
  state.rooms = state.rooms.map(function (r) {
    return Object.assign({}, r, {
      status: "available", isBirthday: false, startedAt: null, orders: [],
      isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
      hourlyRate: 0, rateMode: null, splitInvoiceNumber: null, transferredFrom: null,
    });
  });
  state.activeShiftId = null;
  state.businessDayId = null;
  state.actualCashInput = 0;
  state.activity = [];
  state.cashRecords = [];
  setState_(state);

  logActivity_({
    actorUsername: username, actorRole: "admin", actionType: "PRODUCTION_RESET",
    description: username + " reset test sessions/shifts/orders while keeping the current inventory, procurements, expenses, and suppliers intact.",
  });

  return { ok: true, state: withStockView_(state) };
}


// Fresh start from a cutoff (see the Node server's freshDayOneReset for the
// full description). Deletes ONLY records created BEFORE 1 Dec 2026 08:00
// Cairo; everything on/after it, plus stock, menu, rooms, accounts, the open
// shift and the order counter, is kept. Returns a backup of what was deleted.
// Rewrites each sheet in one pass (kept rows only) instead of row-by-row.
function freshDayOneReset_(username, password, confirmText) {
  const auth = login_(username, password);
  if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was deleted." };
  if (String(confirmText || "").trim().toUpperCase() !== "START FRESH") return { ok: false, error: "Type START FRESH exactly to confirm." };

  // 1 Dec 2026 08:00 Cairo (UTC+2 in December, no DST) = 06:00 UTC.
  const CUTOFF = Date.UTC(2026, 11, 1, 6, 0, 0);
  const stateBefore = getState_();
  const isOld = function (t) { return t !== null && t !== undefined && t !== "" && Number(t) < CUTOFF; };

  const backup = { kind: "glitch-fresh-start-backup", cutoffAt: CUTOFF, createdAt: Date.now(), createdBy: username, tables: {}, appStateBefore: stateBefore };
  const summary = {};
  const pending = []; // computed first, written only after every sheet was read

  // Reads one sheet, splits it into deleted/kept rows, remembers the rewrite.
  function plan(sheetName, shouldDelete) {
    const headers = sheetObjectHeaders_(sheetName);
    const sheet = getSheet_(sheetName);
    ensureHeaders_(sheet, headers);
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    const raw = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
    const kept = [], deleted = [], keptObjs = [];
    raw.forEach(function (r) {
      if (r[0] === "" || r[0] === null) return;
      const obj = {};
      headers.forEach(function (h, i) { obj[h] = r[i] === "" ? null : r[i]; });
      if (shouldDelete(obj)) deleted.push(obj); else { kept.push(r); keptObjs.push(obj); }
    });
    backup.tables[sheetName] = deleted;
    summary[sheetName] = { deleted: deleted.length, kept: kept.length };
    pending.push({ sheet: sheet, lastRow: lastRow, lastCol: lastCol, kept: kept, deletedCount: deleted.length });
    return keptObjs;
  }

  const keptShifts = plan("Shifts", function (r) { return isOld(r.openedAt) && r.id !== stateBefore.activeShiftId; });
  const keptShiftIds = {}; keptShifts.forEach(function (r) { keptShiftIds[r.id] = true; });
  plan("BusinessDays", function (r) { return isOld(r.openedAt) && r.id !== stateBefore.businessDayId; });
  plan("Sessions", function (r) { return isOld(r.endedAt); });
  plan("DailyReconciliations", function (r) { return isOld(r.recordedAt); });
  plan("VoidRequests", function (r) { return isOld(r.ts); });
  plan("ActivityLogs", function (r) { return isOld(r.ts); });
  plan("Ledger", function (r) { return isOld(r.ts); });
  plan("StaffOrders", function (r) { return isOld(r.ts); });
  plan("StaffAllowanceUsage", function (r) { return r.shiftId && !keptShiftIds[r.shiftId]; });
  plan("RestockLog", function (r) { return isOld(r.ts); });
  plan("WasteInvoices", function (r) { return isOld(r.ts); });
  plan("InventorySnapshots", function (r) { return isOld(r.archivedAt); });
  const keptInvoices = plan("PurchaseInvoices", function (r) { return isOld(r.createdAt !== null && r.createdAt !== undefined ? r.createdAt : r.invoiceDate); });
  const keptInvoiceIds = {}; keptInvoices.forEach(function (r) { keptInvoiceIds[r.id] = true; });
  plan("PurchaseInvoiceItems", function (r) { return r.invoiceId && !keptInvoiceIds[r.invoiceId]; });
  plan("SupplierPayments", function (r) { return isOld(r.ts); });

  // Write phase: blank the data area, then put the kept rows straight back.
  pending.forEach(function (p) {
    if (p.deletedCount === 0) return; // nothing to delete in this sheet
    if (p.lastRow > 1 && p.lastCol > 0) p.sheet.getRange(2, 1, p.lastRow - 1, p.lastCol).clearContent();
    if (p.kept.length > 0) p.sheet.getRange(2, 1, p.kept.length, p.lastCol).setValues(p.kept);
  });

  const state = getState_();
  state.activity = (state.activity || []).filter(function (x) { return !isOld(x && x.ts); });
  state.cashRecords = (state.cashRecords || []).filter(function (x) { return !isOld(x && x.ts); });
  setState_(state);

  logActivity_({
    actorUsername: username, actorRole: "admin", actionType: "PRODUCTION_RESET",
    description: username + " cleared all history before 1 Dec 2026 08:00 (Fresh Start) — records from that moment on, stock, menu, rooms and accounts were kept.",
  });
  return { ok: true, state: withStockView_(getState_()), backup: backup, summary: summary };
}

// Wipes the ENTIRE stock system — every raw material, every batch,
// restock history, and waste invoice history — for a genuinely clean
// slate. Deliberately separate from Production Reset, which preserves
// RawMaterials/Batches as configuration. This is destructive to menu
// item recipes too: any menu item's ingredients will point at
// materials that no longer exist until recipes are rebuilt against the
// new material list.
// "اعتماد كبداية شهر جديد" — Monthly Rollover. For EVERY material:
// takes the current Actual Stock (physical count) if one has been
// entered, otherwise falls back to the current System Balance;
// consolidates all existing batches into ONE new batch representing
// that quantity; sets that as the new, permanently-locked Opening
// Stock for the new period; and clears the Actual Count so it
// correctly shows "not yet counted this period" until the next
// physical audit. Consolidating batches is what resets the
// Purchases/In and Sales & Waste/Out counters, since both are DERIVED
// from the full batch history.
function bizRolloverInventory_(username) {
  const materials = readObjects_("RawMaterials");
  const batches = readObjects_("Batches");

  const missing = materials.filter(function (m) { return m.actualStock === null || m.actualStock === undefined || m.actualStock === ""; });
  if (missing.length > 0) {
    return { ok: false, error: "Enter Actual Stock for all materials before confirming the audit — missing: " + missing.map(function (m) { return m.name; }).join(", ") };
  }

  const now = Date.now();
  const monthDate = new Date(now);
  const monthLabel = monthDate.getFullYear() + "-" + String(monthDate.getMonth() + 1).padStart(2, "0");
  let count = 0;

  materials.forEach(function (m) {
    const matBatches = batches.filter(function (b) { return b.materialId === m.id; });
    const initialStock = matBatches.reduce(function (a, b) { return a + Number(b.qtyPurchased); }, 0);
    const systemBalance = matBatches.reduce(function (a, b) { return a + Number(b.qtyRemaining); }, 0);
    const actualStock = (m.actualStock === null || m.actualStock === undefined || m.actualStock === "") ? null : Number(m.actualStock);
    const newOpening = actualStock !== null ? actualStock : systemBalance;

    // Snapshot the period that's ENDING, before the reset below wipes it.
    const openingStock = Number(m.openingStock) || 0;
    const purchasesIn = Math.round((initialStock - openingStock) * 1e6) / 1e6;
    const salesWasteOut = initialStock - systemBalance;
    const unitCost = Number(m.unitCost) || 0;
    appendObject_("InventorySnapshots", {
      id: newId_("snap"), month: monthLabel, archivedAt: now, materialId: m.id, materialName: m.name,
      unit: m.unit, category: m.category || "", openingBalance: openingStock, purchasesIn: purchasesIn,
      salesWasteOut: salesWasteOut, finalSystemBalance: systemBalance, finalActualCount: actualStock,
      unitCost: unitCost, totalValue: Math.round((actualStock !== null ? actualStock : systemBalance) * unitCost * 100) / 100,
      archivedBy: username || null,
    });

    matBatches.forEach(function (b) { updateObjectById_("Batches", b.id, { qtyPurchased: 0, qtyRemaining: 0 }); });
    if (newOpening > 0) {
      appendObject_("Batches", {
        id: newId_("batch"), materialId: m.id, supplierId: null,
        qtyPurchased: newOpening, qtyRemaining: newOpening, unitCost: m.unitCost,
        purchasedAt: now, source: "openingStock",
      });
    }
    updateObjectById_("RawMaterials", m.id, { openingStock: newOpening, actualStock: null, actualStockUpdatedAt: null, actualStockUpdatedBy: null });
    count++;
  });

  return { ok: true, count: count, month: monthLabel };
}

function resetInventory_(username, password) {
  const auth = login_(username, password);
  if (!auth.ok || auth.role !== "admin") {
    return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };
  }

  ["RawMaterials", "Batches", "RestockLog", "WasteInvoices"].forEach(function (name) { clearSheetData_(name); });

  logActivity_({
    actorUsername: username, actorRole: "admin", actionType: "PRODUCTION_RESET",
    description: username + " reset the entire Stock Inventory system — every raw material, batch, restock " +
      "log, and waste invoice was permanently deleted. Menu item recipes now reference materials that no " +
      "longer exist until rebuilt against the new material list.",
  });

  return { ok: true, state: withStockView_(getState_()) };
}

function bizCloseBusinessDay_(state, sessions, shifts, ledger, username) {
  if (!state.businessDayId) return { ok: false, error: "No business day is currently open", state: state };
  if (state.activeShiftId) return { ok: false, error: "Close the active shift before closing the business day", state: state };
  const bdId = state.businessDayId;

  const bdShifts = shifts.filter((sh) => sh.businessDayId === bdId);
  const shiftIds = bdShifts.map((sh) => sh.id);
  const bdSessions = sessions.filter((s) => s.shiftId && shiftIds.indexOf(s.shiftId) !== -1);

  const totalRevenue = bdSessions.reduce((a, s) => a + s.total, 0);
  const vatTotal = bdSessions.reduce((a, s) => a + (Number(s.vatAmount) || 0), 0);
  const netSales = totalRevenue - vatTotal;
  const totalCash = bdSessions.reduce((a, s) => a + s.cashAmount, 0);
  const totalVisa = bdSessions.reduce((a, s) => a + s.visaAmount, 0);
  const totalInstapay = bdSessions.reduce((a, s) => a + s.instapayAmount, 0);

  const bdRecord = readObjects_("BusinessDays").find((b) => b.id === bdId);
  const windowStart = bdRecord ? bdRecord.openedAt : 0;
  const now = Date.now();
  // Expenses: anything in the Ledger posted during this business day's
  // time window, not strictly by shiftId — this correctly catches
  // recurring-expense payments and staff consumption that aren't tied to
  // any specific shift but still belong to this operating period.
  const totalExpenses = ledger
    .filter((l) => l.direction === "outflow" && l.status === "approved" && l.ts >= windowStart && l.ts <= now)
    .reduce((a, l) => a + Number(l.amount), 0);
  const netProfit = Math.round((netSales - totalExpenses) * 100) / 100;

  updateObjectById_("BusinessDays", bdId, {
    closedAt: now,
    totalRevenue: Math.round(totalRevenue * 100) / 100,
    vatTotal: Math.round(vatTotal * 100) / 100,
    netSales: Math.round(netSales * 100) / 100,
    totalCash: Math.round(totalCash * 100) / 100,
    totalVisa: Math.round(totalVisa * 100) / 100,
    totalInstapay: Math.round(totalInstapay * 100) / 100,
    totalExpenses: Math.round(totalExpenses * 100) / 100,
    netProfit: netProfit,
    shiftCount: bdShifts.length,
    closedBy: username,
  });

  state.businessDayId = null;
  pushActivity_(state, "Business day closed by " + username + " — " + totalRevenue.toFixed(2) + " EGP" + " revenue across " + bdShifts.length + " shift(s)");
  return {
    ok: true, state: state, businessDayId: bdId, totalRevenue: totalRevenue, vatTotal: vatTotal, netSales: netSales, totalCash: totalCash,
    totalVisa: totalVisa, totalInstapay: totalInstapay, totalExpenses: totalExpenses, netProfit: netProfit, shiftCount: bdShifts.length,
  };
}

function bizCloseActiveShift_(state, sessions, ledger, shifts, actualCash, forced, lat, lng) {
  if (!state.activeShiftId) return { ok: false, error: "No active shift to close", state: state };
  const shiftId = state.activeShiftId;
  const shift = shifts.find((sh) => sh.id === shiftId);
  const shiftSessions = sessions.filter((s) => s.shiftId === shiftId);
  const cashSales = shiftSessions.reduce((a, s) => a + (Number(s.cashAmount) || 0), 0);
  const drawerExpenses = ledger
    .filter((l) => l.shiftId === shiftId && l.status === "approved" && l.paidFromDrawer && l.direction === "outflow")
    .reduce((a, l) => a + Number(l.amount), 0);
  const expectedCash = (shift ? shift.openingBalance : 0) + cashSales - drawerExpenses;
  const closingActualCash = typeof actualCash === "number" ? actualCash : (state.actualCashInput || 0);
  const discrepancy = closingActualCash - expectedCash;

  updateObjectById_("Shifts", shiftId, {
    closedAt: Date.now(),
    closingActualCash: closingActualCash,
    expectedCash: expectedCash,
    discrepancy: discrepancy,
    forced: !!forced,
    closedLat: typeof lat === "number" ? lat : null,
    closedLng: typeof lng === "number" ? lng : null,
  });
  state.activeShiftId = null;
  state.actualCashInput = 0;
  pushActivity_(
    state,
    (forced ? "Admin force-closed shift" : "Shift closed") +
      " — expected " + expectedCash.toFixed(2) + " EGP" + ", counted " + closingActualCash.toFixed(2) + " EGP",
  );
  return {
    ok: true, state: state,
    closedShift: { id: shiftId, expectedCash: expectedCash, closingActualCash: closingActualCash, discrepancy: discrepancy },
  };
}

// Re-runs the exact same expected-cash formula bizCloseActiveShift_
// uses, against a shift that's already closed, and overwrites its
// stored expectedCash/discrepancy with the freshly computed result.
// See the local server's identical function for the full reasoning.
function bizRecalculateClosedShift_(sessions, ledger, shift) {
  if (!shift) return { ok: false, error: "Shift not found." };
  if (!shift.closedAt) return { ok: false, error: "This shift is still active — use End Shift instead, not this tool." };
  const shiftSessions = sessions.filter(function (s) { return s.shiftId === shift.id; });
  const cashSales = shiftSessions.reduce(function (a, s) { return a + (Number(s.cashAmount) || 0); }, 0);
  const drawerExpenses = ledger
    .filter(function (l) { return l.shiftId === shift.id && l.status === "approved" && l.paidFromDrawer && l.direction === "outflow"; })
    .reduce(function (a, l) { return a + Number(l.amount); }, 0);
  const newExpectedCash = shift.openingBalance + cashSales - drawerExpenses;
  const actualCash = Number(shift.closingActualCash) || 0;
  const newDiscrepancy = actualCash - newExpectedCash;
  return {
    ok: true,
    before: { expectedCash: shift.expectedCash, discrepancy: shift.discrepancy },
    after: { expectedCash: newExpectedCash, discrepancy: newDiscrepancy },
  };
}

// ---------- Staff Orders & Consumption ----------
// Standard menu prices are used (for costing/inventory consistency), but
// the amount is routed to a Staff Consumption EXPENSE, never counted as
// retail sales revenue — this never touches state.rooms or Sessions.
function bizSubmitStaffOrder_(state, batches, staffId, staffName, items) {
  const trimmedName = (staffName || "").trim();
  if (!trimmedName) return { ok: false, error: "Staff member name is required", state: state };
  if (!items || items.length === 0) return { ok: false, error: "No items selected", state: state };

  let usage = null;
  if (staffId && state.activeShiftId) {
    usage = readObjects_("StaffAllowanceUsage").find(function (u) { return u.shiftId === state.activeShiftId && u.staffId === staffId; }) || null;
  }
  let teaClaimed = usage ? !!usage.teaClaimed : false;
  let coffeeClaimed = usage ? !!usage.coffeeClaimed : false;
  const usageChanges = {};

  let totalAmount = 0;
  const orderLines = [];
  for (const req of items) {
    const menuItem = state.menu.find((m) => m.id === req.menuItemId);
    if (!menuItem) return { ok: false, error: "Item not found", state: state };
    if (!req.qty || req.qty <= 0) return { ok: false, error: "Invalid quantity for " + menuItem.name, state: state };
    // No stock check: a staff order goes through even when ingredients are
    // short, and the shortfall is deducted as negative stock.

    let freeQty = 0;
    if (staffId && state.activeShiftId) {
      if (menuItem.staffAllowanceRole === "tea" && !teaClaimed) { freeQty = 1; teaClaimed = true; usageChanges.teaClaimed = true; }
      else if (menuItem.staffAllowanceRole === "coffee" && !coffeeClaimed) { freeQty = 1; coffeeClaimed = true; usageChanges.coffeeClaimed = true; }
    }
    freeQty = Math.min(freeQty, req.qty);
    const paidQty = req.qty - freeQty;

    if (freeQty > 0) {
      orderLines.push({ menuItemId: req.menuItemId, name: menuItem.name + " (Staff Allowance)", qty: freeQty, price: 0 });
    }
    if (paidQty > 0) {
      orderLines.push({ menuItemId: req.menuItemId, name: menuItem.name, qty: paidQty, price: menuItem.price });
      totalAmount += paidQty * menuItem.price;
    }
  }

  let cogs = 0;
  const touchedBatchIds = [];
  orderLines.forEach((line) => {
    const menuItem = state.menu.find((m) => m.id === line.menuItemId);
    menuItem.ingredients.forEach((ing) => {
      const res = consumeFifo_(batches, ing.stockId, ing.qty * line.qty);
      cogs += res.cost;
      touchedBatchIds.push.apply(touchedBatchIds, res.touched);
    });
  });

  if (Object.keys(usageChanges).length > 0) {
    if (usage) {
      updateObjectById_("StaffAllowanceUsage", usage.id, usageChanges);
    } else {
      appendObject_("StaffAllowanceUsage", {
        id: newId_("salw"), shiftId: state.activeShiftId, staffId: staffId,
        teaClaimed: !!usageChanges.teaClaimed, coffeeClaimed: !!usageChanges.coffeeClaimed,
      });
    }
  }

  const staffOrder = {
    id: newId_("staff"), ts: Date.now(), staffName: trimmedName, items: orderLines,
    totalAmount: totalAmount, cogs: cogs, processedBy: null, shiftId: state.activeShiftId || null,
  };
  pushActivity_(state, "Staff order: " + trimmedName + " — " + totalAmount.toFixed(2) + " EGP" + " (" + orderLines.length + " item(s))");
  return { ok: true, state: state, touchedBatchIds: Array.from(new Set(touchedBatchIds)), staffOrder: staffOrder };
}

// ---------- Manual Stock Adjustment (admin) ----------
// Positive delta: logs a new batch (an administrative addition — Opening
// Balance or a correction that found MORE stock than expected). Negative
// delta: consumes existing batches via FIFO, same as a sale would (Waste,
// or a correction that found LESS than expected). Either way this is
// fully audited via the Activity Log, and Waste additionally posts to the
// financial ledger as a real cost.
function adjustStock_(materialId, deltaQty, reason, note, username) {
  const batches = readObjects_("Batches");
  const before = batches.filter((b) => b.materialId === materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
  let cost = 0;
  if (deltaQty > 0) {
    appendObject_("Batches", {
      id: newId_("batch"), materialId: materialId, supplierId: null,
      qtyPurchased: deltaQty, qtyRemaining: deltaQty, unitCost: 0,
      purchasedAt: Date.now(), source: "dailyFresh",
    });
  } else if (deltaQty < 0) {
    const res = consumeFifo_(batches, materialId, Math.abs(deltaQty));
    cost = res.cost;
    writeBatchesBack_(batches, res.touched);
  }
  const after = before + deltaQty;

  if (reason === "waste" && deltaQty < 0 && cost > 0) {
    appendObject_("Ledger", {
      id: newId_("ledg"), ts: Date.now(), amount: cost, direction: "outflow", type: "manualAdjustment",
      category: "Operational Waste / Damaged Goods", description: "Manual stock adjustment: " + (note || "waste"),
      supplierId: null, staffUsername: username, status: "approved", receiptUrl: null,
      paidFromDrawer: false, shiftId: null, materialId: materialId, qty: Math.abs(deltaQty), unitCost: null,
    });
  }

  return { ok: true, before: before, after: after, cost: cost };
}

// Adjust/Restock with carryover consolidation: whatever's still remaining
// from prior batches gets folded into ONE fresh batch alongside the new
// quantity, and old batches are retired (qtyRemaining zeroed, but their
// qtyPurchased/history stays for lifetime audit purposes). This is what
// makes "consumed since restock" reset to 0 on every restock instead of
// growing forever across the material's whole lifetime.
const WASTE_INVOICE_REASONS = {
  spill: "Spill",
  expired: "Expired",
  training: "Training",
  prepError: "Preparation Error",
};

// Distinct from Wasted/Marketing (which wastes finished MENU ITEMS off
// the virtual table, deducting their recipe ingredients). This wastes a
// RAW MATERIAL directly — spoiled coffee beans, an expired carton of
// milk — with no menu item or recipe involved at all.
// "Stock Re-alignment" -- admin bulk physical-count override. Sets each
// counted material's system balance to EXACTLY the physical count: a
// deficit consumes batches oldest-first (like a sale would), a surplus
// adds one new "auditBaseline" batch. The count also becomes the
// material's Actual Stock, so the variance reads zero and every future
// POS sale / recipe FIFO deduction starts from this number. Validated in
// full BEFORE anything is written (all-or-nothing). Returns one row per
// material so the caller can write INVENTORY_AUDIT_ADJUSTMENT log lines.
function bizRealignStock_(counts, username) {
  if (!Array.isArray(counts) || counts.length === 0) return { ok: false, error: "Enter at least one physical count." };
  const materials = readObjects_("RawMaterials");
  const batches = readObjects_("Batches");
  const seen = {};
  const plan = [];
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i] || {};
    const material = materials.find((m) => m.id === c.materialId);
    if (!material) return { ok: false, error: "Material not found: " + c.materialId };
    if (seen[material.id]) return { ok: false, error: material.name + " appears twice." };
    seen[material.id] = true;
    const actual = Number(c.actualStock);
    if (c.actualStock === "" || c.actualStock === null || c.actualStock === undefined || !isFinite(actual) || actual < 0 || actual > 1e7) {
      return { ok: false, error: "Invalid count for " + material.name + "." };
    }
    plan.push({ material, actual });
  }
  const now = Date.now();
  const results = [];
  plan.forEach((p) => {
    const m = p.material;
    const before = batches.filter((b) => b.materialId === m.id).reduce((a, b) => a + (Number(b.qtyRemaining) || 0), 0);
    const variance = Math.round((p.actual - before) * 1e6) / 1e6;
    if (variance < -1e-9) {
      const res = consumeFifo_(batches, m.id, Math.abs(variance));
      writeBatchesBack_(batches, res.touched);
    } else if (variance > 1e-9) {
      const res = restoreFifo_(batches, m.id, variance, Number(m.unitCost) || 0, now, "auditBaseline");
      appendObject_("Batches", res.newBatch);
    }
    updateObjectById_("RawMaterials", m.id, { actualStock: p.actual, actualStockUpdatedAt: now, actualStockUpdatedBy: username });
    const unitCost = Number(m.unitCost) || 0;
    results.push({
      materialId: m.id, materialName: m.name, unit: m.unit, expectedStock: before, actualStock: p.actual,
      variance, unitCost, varianceValue: Math.round(Math.abs(variance) * unitCost * 100) / 100,
    });
  });
  return { ok: true, results };
}

// Where did the stock go? Read-only trace for ONE material: every batch
// ever created for it (by source), plus what the recorded orders should
// have consumed (closed sessions + open rooms, using the CURRENT recipe)
// versus what the batches say was actually used. Whatever isn't
// explained by orders/waste invoices/audit write-offs is reported as
// "unexplained" -- that's the number to chase (wrong unit on entry,
// recipe edited after the fact, staff meals, waste/marketing, etc.).
const TRACE_ADDED_SOURCES_ = { restock: 1, openingStock: 1, dailyFresh: 1, stockedBatch: 1, invoice: 1, supplierInvoice: 1 };
const TRACE_RETURN_SOURCES_ = { orderRestore: 1, auditAdjustment: 1, auditBaseline: 1 };
function bizStockTrace_(materialId) {
  const material = readObjects_("RawMaterials").find((m) => m.id === materialId);
  if (!material) return { ok: false, error: "Material not found" };
  const state = getState_();
  const recipeQty = {};
  (state.menu || []).forEach((item) => {
    const q = (item.ingredients || []).filter((i) => i.stockId === materialId).reduce((a, i) => a + (Number(i.qty) || 0), 0);
    if (q > 0) recipeQty[item.id] = { name: item.name, perUnit: q };
  });
  const batches = readObjects_("Batches").filter((b) => b.materialId === materialId)
    .sort((a, b) => Number(a.purchasedAt) - Number(b.purchasedAt))
    .map((b) => ({ id: b.id, ts: Number(b.purchasedAt) || 0, source: b.source || "purchase", qtyPurchased: Number(b.qtyPurchased) || 0, qtyRemaining: Number(b.qtyRemaining) || 0, unitCost: Number(b.unitCost) || 0 }));
  const orderRows = [];
  const pushOrders = (orders, ts, ref) => {
    (orders || []).forEach((o) => {
      const r = recipeQty[o.menuItemId];
      if (r) orderRows.push({ ts, ref, itemName: r.name, orderQty: Number(o.qty) || 0, perUnit: r.perUnit, consumed: r.perUnit * (Number(o.qty) || 0) });
    });
  };
  readSessions_().forEach((s) => pushOrders(s.orders, s.endedAt, "Order #" + (s.orderNumber || s.id)));
  (state.rooms || []).forEach((r) => pushOrders(r.orders, Date.now(), "Open: " + r.name));
  orderRows.sort((a, b) => b.ts - a.ts);
  const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
  const added = sum(batches.filter((b) => TRACE_ADDED_SOURCES_[b.source] || !TRACE_RETURN_SOURCES_[b.source]), (b) => b.qtyPurchased);
  const returned = sum(batches.filter((b) => TRACE_RETURN_SOURCES_[b.source]), (b) => b.qtyPurchased);
  const remaining = sum(batches, (b) => b.qtyRemaining);
  const totalUsed = added + returned - remaining;
  const byOrders = sum(orderRows, (r) => r.consumed);
  const wasteInvoices = readObjects_("WasteInvoices").filter((w) => w.materialId === materialId);
  const byWaste = sum(wasteInvoices, (w) => Number(w.wastedQty) || 0);
  const audits = readObjects_("ActivityLogs").filter((l) => (l.actionType === "ACTUAL_STOCK_SET" || l.actionType === "INVENTORY_AUDIT_ADJUSTMENT") && l.after).map((l) => {
    let a = {}; try { a = JSON.parse(l.after); } catch (e) { a = {}; }
    return { ts: Number(l.ts) || 0, actor: l.actorUsername, ...a };
  }).filter((a) => a.materialId === materialId);
  const byAuditWriteOff = sum(audits.filter((a) => a.variance < 0), (a) => Math.abs(a.variance));
  const unexplained = Math.round((totalUsed - byOrders - byWaste - byAuditWriteOff) * 1e6) / 1e6;
  return {
    ok: true, materialName: material.name, unit: material.unit, remaining,
    summary: { added, returned, totalUsed, byOrders, byWaste, byAuditWriteOff, unexplained },
    batches, orderRows: orderRows.slice(0, 200), orderRowCount: orderRows.length,
    wasteInvoices: wasteInvoices.map((w) => ({ ts: Number(w.ts), qty: Number(w.wastedQty), reason: w.reasonLabel })),
    audits, recipes: Object.keys(recipeQty).map((k) => ({ itemName: recipeQty[k].name, perUnit: recipeQty[k].perUnit })),
  };
}


function bizSubmitWasteInvoice_(materialId, wastedQty, reason, note, username, shiftId) {
  if (!WASTE_INVOICE_REASONS[reason]) return { ok: false, error: "Select a reason (Spill, Expired, or Training)." };
  const qty = Number(wastedQty) || 0;
  if (qty <= 0) return { ok: false, error: "Enter a wasted quantity greater than zero." };

  const material = readObjects_("RawMaterials").find((m) => m.id === materialId);
  if (!material) return { ok: false, error: "Material not found." };

  const batches = readObjects_("Batches");
  const remaining = batches.filter((b) => b.materialId === materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
  if (qty > remaining + 1e-9) {
    return { ok: false, error: "Only " + remaining + " " + material.unit + " of " + material.name + " in stock — can't waste " + qty + "." };
  }

  const res = consumeFifo_(batches, materialId, qty);
  writeBatchesBack_(batches, res.touched);

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let invoiceNumber;
  try {
    const state = getState_();
    state.wasteInvoiceCounter = (state.wasteInvoiceCounter || 0) + 1;
    invoiceNumber = state.wasteInvoiceCounter;
    setState_(state);
  } finally {
    lock.releaseLock();
  }

  const now = Date.now();
  const invoice = {
    id: newId_("wasteinv"), invoiceNumber: invoiceNumber, ts: now, materialId: materialId, materialName: material.name,
    unit: material.unit, wastedQty: qty, reason: reason, reasonLabel: WASTE_INVOICE_REASONS[reason], note: note || "",
    unitCost: material.unitCost, totalCost: res.cost, loggedBy: username, shiftId: shiftId || null,
  };
  appendObject_("WasteInvoices", invoice);

  if (res.cost > 0) {
    appendObject_("Ledger", {
      id: newId_("ledg"), ts: now, amount: res.cost, direction: "outflow", type: "manualAdjustment",
      category: "Raw Material Waste",
      description: "Waste Invoice #" + String(invoiceNumber).padStart(3, "0") + ": " + qty + " " + material.unit + " " + material.name + " — " + WASTE_INVOICE_REASONS[reason] + (note ? " (" + note + ")" : ""),
      supplierId: null, staffUsername: username, status: "approved", receiptUrl: null,
      paidFromDrawer: false, shiftId: shiftId || null, materialId: materialId, qty: qty, unitCost: material.unitCost, paymentSource: null,
    });
  }

  return { ok: true, invoice: invoice };
}

function bizRestockMaterial_(materialId, qtyAdded, unitCost, username) {
  if (!qtyAdded || qtyAdded <= 0) return { ok: false, error: "Enter a quantity greater than zero" };
  const materials = readObjects_("RawMaterials");
  const material = materials.find((m) => m.id === materialId);
  if (!material) return { ok: false, error: "Material not found" };

  const batches = readObjects_("Batches");
  const existing = batches.filter((b) => b.materialId === materialId && Number(b.qtyRemaining) > 0);
  const carryover = existing.reduce((a, b) => a + Number(b.qtyRemaining), 0);

  // Retire old batches by closing their books at exactly what was already
  // consumed from them — NOT just zeroing qtyRemaining. If we left
  // qtyPurchased untouched, the carryover portion would be double-counted
  // forever (once in this old batch's history, again in the new
  // consolidated batch), silently inflating every lifetime total.
  existing.forEach((b) => {
    const consumedFromThisBatch = Number(b.qtyPurchased) - Number(b.qtyRemaining);
    updateObjectById_("Batches", b.id, { qtyPurchased: consumedFromThisBatch, qtyRemaining: 0 });
  });

  const newTotal = qtyAdded + carryover;
  const finalUnitCost = typeof unitCost === "number" && unitCost >= 0 ? unitCost : (Number(material.unitCost) || 0);
  const now = Date.now();
  appendObject_("Batches", {
    id: newId_("batch"), materialId: materialId, supplierId: null,
    qtyPurchased: newTotal, qtyRemaining: newTotal, unitCost: finalUnitCost,
    purchasedAt: now, source: "restock",
  });

  if (typeof unitCost === "number" && unitCost >= 0) {
    updateObjectById_("RawMaterials", materialId, { unitCost: unitCost, lastPurchaseCost: unitCost });
  }

  appendObject_("RestockLog", {
    id: newId_("restock"), ts: now, materialId: materialId, materialName: material.name,
    qtyAdded: qtyAdded, carryoverAdded: carryover, newTotal: newTotal, unitCost: finalUnitCost, performedBy: username,
  });

  return { ok: true, materialName: material.name, qtyAdded: qtyAdded, carryover: carryover, newTotal: newTotal, unitCost: finalUnitCost };
}

function readRestockLog_() {
  return readObjects_("RestockLog").sort(function (a, b) { return b.ts - a.ts; });
}

// ---------- Derived "stock" view for backward-compat with the UI's low
// -stock alerts (initialStock = ever purchased, used = ever consumed) ----
function computeStockView_(materials, batches) {
  return materials.map((m) => {
    const matBatches = batches.filter((b) => b.materialId === m.id);
    const snap6 = (n) => Math.round(n * 1e6) / 1e6;
    const initialStock = snap6(matBatches.reduce((a, b) => a + Number(b.qtyPurchased), 0));
    const remaining = snap6(matBatches.reduce((a, b) => a + Number(b.qtyRemaining), 0));
    const unitCost = Number(m.unitCost) || 0;
    const actualStock = (m.actualStock === null || m.actualStock === undefined || m.actualStock === "") ? null : Number(m.actualStock);
    // "Current epoch" = the most recently added batch (i.e. since the last
    // restock/consolidation) — its own consumption resets to 0 every time
    // a restock folds the old remainder into a fresh batch.
    const newest = matBatches.reduce((a, b) => (!a || Number(b.purchasedAt) > Number(a.purchasedAt) ? b : a), null);
    // Perpetual Inventory Ledger fields — Opening Stock is the one
    // permanent historical fact (locked from editing at the API level);
    // Purchases/In is everything added since then (initialStock already
    // includes the opening batch, subtracting it isolates true
    // purchases); Sales & Waste/Out is exactly the existing `used`
    // figure — recipe consumption + waste-marketing + waste invoices all
    // already flow through the same FIFO consumption. System Balance =
    // Opening + Purchases - Out holds by construction, since Out is
    // DERIVED that way, not independently tracked.
    const openingStock = Number(m.openingStock) || 0;
    const purchasesIn = Math.round((initialStock - openingStock) * 1e6) / 1e6;
    return {
      id: m.id,
      name: m.name,
      unit: m.unit,
      initialStock: initialStock,
      used: snap6(initialStock - remaining),
      minStock: Number(m.minStockAlert) || 0,
      unitCost: unitCost,
      remaining: remaining,
      totalValue: Math.round(remaining * unitCost * 100) / 100,
      usedSinceRestock: newest ? Number(newest.qtyPurchased) - Number(newest.qtyRemaining) : 0,
      lastRestockAt: newest ? Number(newest.purchasedAt) : null,
      actualStock: actualStock,
      actualStockUpdatedAt: m.actualStockUpdatedAt || null,
      actualStockUpdatedBy: m.actualStockUpdatedBy || null,
      variance: actualStock === null ? null : Math.round((actualStock - remaining) * 100) / 100,
      openingStock: openingStock, purchasesIn: purchasesIn, salesWasteOut: snap6(initialStock - remaining), systemBalance: remaining,
      actualCountValue: actualStock === null ? null : Math.round(actualStock * unitCost * 100) / 100,
      category: m.category || "", storageLocation: m.storageLocation || "", lastPurchaseCost: Number(m.lastPurchaseCost) || unitCost,
    };
  });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ error: "Invalid JSON body" });
  }

  if (!body.secret || body.secret !== getSecret_()) {
    return json_({ error: "forbidden" });
  }

  CALLER_ROLE_ = null;
  try {
    if (body.username) {
      const callerRow = accountsRows_().rows.filter(function (r) { return r[0] === body.username; })[0];
      CALLER_ROLE_ = callerRow ? callerRow[2] : null;
    }
  } catch (err) { CALLER_ROLE_ = null; }

  // Handled outside the lock — receipt upload to Drive is slow I/O and
  // shouldn't stall unrelated requests while it runs.
  if (body.action === "submitPurchase") {
    return handleSubmitPurchase_(body);
  }
  if (body.action === "submitExpense") {
    return handleSubmitExpense_(body);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    switch (body.action) {
      case "login": {
        const result = login_(body.username, body.password);
        if (result.ok) {
          logActivity_({
            actorUsername: result.username, actorRole: result.role, actionType: "LOGIN_SUCCESS",
            description: result.username + " (" + result.role + ") logged in",
          });
        } else {
          logActivity_({
            actorUsername: body.username, actorRole: "unknown", actionType: "LOGIN_FAILED",
            description: "Failed login attempt for username '" + body.username + "'",
          });
        }
        return json_(result);
      }

      // Generic on-the-spot admin authorization check (manager-key-style
      // override) — does NOT create a session, just confirms these
      // credentials belong to an admin right now. Any future "cashier
      // needs an admin to approve this instantly" flow can reuse this.
      case "verifyAdminAuth": {
        const result = login_(body.adminUsername, body.adminPassword);
        const ok = result.ok && result.role === "admin";
        if (!ok) {
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "LOGIN_FAILED",
            description: "Failed on-the-spot admin authorization attempt (target: '" + (body.adminUsername || "") + "')",
          });
        }
        return json_({ ok: ok, adminUsername: ok ? result.username : null });
      }

      case "getAccounts":
        requireRole_(body.username, ["admin"]);
        return json_({ accounts: getAccounts_() });

      // Step-up re-authentication: creating a login (especially another
      // admin's) is sensitive enough that an already-open session isn't
      // enough on its own -- the acting admin must re-enter THEIR OWN
      // current password right now, verified fresh against the
      // Accounts sheet (same login_ check as signing in), before the
      // row is appended. Deliberately pinned to body.username (whoever
      // requireRole_ already confirmed is the acting admin) rather than
      // an arbitrary admin username, unlike the generic verifyAdminAuth
      // manager-key override above.
      case "addAccount": {
        requireRole_(body.username, ["admin"]);
        const authCheck = login_(body.username, body.adminPassword);
        if (!authCheck.ok || authCheck.role !== "admin") {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "LOGIN_FAILED",
            description: "Failed password re-confirmation before creating account '" + body.newUsername + "'",
          });
          return json_({ ok: false, error: "كلمة السر غير صحيحة" });
        }
        const result = addAccount_(body.newUsername, body.newPassword, body.newRole);
        if (result.ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "ACCOUNT_CREATED",
            description: "Created account '" + body.newUsername + "' with role " + body.newRole,
            after: { username: body.newUsername, role: body.newRole },
          });
        }
        return json_(result);
      }

      case "updateAccount": {
        requireRole_(body.username, ["admin"]);
        const accountsBefore = getAccounts_();
        const before = accountsBefore.find((a) => a.username === body.originalUsername);
        const result = updateAccount_(body.originalUsername, {
          username: body.username_new,
          password: body.password,
          role: body.role,
        });
        if (result.ok) {
          const roleChanged = before && body.role && before.role !== body.role;
          logActivity_({
            actorUsername: body.username, actorRole: "admin",
            actionType: roleChanged ? "ACCOUNT_ROLE_CHANGED" : (body.password ? "ACCOUNT_PASSWORD_CHANGED" : "ACCOUNT_ROLE_CHANGED"),
            description: "Updated account '" + body.originalUsername + "'" + (roleChanged ? " — role changed to " + body.role : "") + (body.password ? " — password changed" : ""),
            before: before, after: { username: body.username_new || body.originalUsername, role: body.role || (before && before.role) },
          });
        }
        return json_(result);
      }

      case "deleteAccount": {
        requireRole_(body.username, ["admin"]);
        const before = getAccounts_().find((a) => a.username === body.targetUsername);
        const result = deleteAccount_(body.targetUsername);
        if (result.ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "ACCOUNT_DELETED",
            description: "Deleted account '" + body.targetUsername + "'",
            before: before,
          });
        }
        return json_(result);
      }

      case "getState": {
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ state: withStockView_(getState_()) });
      }

      // ---- Atomic business actions: read + mutate + write in ONE locked call ----

      case "setRoomRate": {
        requireRole_(body.username, ["admin"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const state = bizSetRoomRate_(state0, body.roomId, body.singleRate, body.multiRate);
        setState_(state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ROOM_RATE_CHANGED",
          location: before ? before.name : body.roomId,
          description: (before ? before.name : body.roomId) + " rates changed to Single " + body.singleRate + " EGP/hr, Multi " + body.multiRate + " EGP/hr",
          before: before ? { singleRate: before.singleRate, multiRate: before.multiRate } : null,
          after: { singleRate: body.singleRate, multiRate: body.multiRate },
        });
        return json_({ state: withStockView_(state) });
      }
      case "renameRoom": {
        requireRole_(body.username, ["admin"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const result = bizRenameRoom_(state0, body.roomId, body.name);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(state0) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ROOM_RATE_CHANGED",
          location: before ? before.name : body.roomId,
          description: "Renamed '" + (before ? before.name : body.roomId) + "' to '" + body.name + "'",
          before: before ? { name: before.name } : null,
          after: { name: body.name },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "addOwnerTable": {
        requireRole_(body.username, ["admin"]);
        const state0b = getState_();
        const result = bizAddOwnerTable_(state0b, body.name);
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ROOM_ADDED",
          location: result.room.name,
          description: body.username + " added a new owner table: " + result.room.name,
          before: null,
          after: { id: result.room.id, name: result.room.name },
        });
        return json_({ ok: true, state: withStockView_(result.state), room: result.room });
      }

      case "deleteOwnerTable": {
        requireRole_(body.username, ["admin"]);
        const deleteState0 = getState_();
        const deleteResult = bizDeleteOwnerTable_(deleteState0, body.roomId);
        if (!deleteResult.ok) return json_({ ok: false, error: deleteResult.error, state: withStockView_(deleteState0) });
        setState_(deleteResult.state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ROOM_DELETED",
          location: deleteResult.room.name,
          description: body.username + " removed owner table: " + deleteResult.room.name,
          before: { id: deleteResult.room.id, name: deleteResult.room.name },
          after: null,
        });
        return json_({ ok: true, state: withStockView_(deleteResult.state) });
      }

      case "setRoomAvatar": {
        requireRole_(body.username, ["admin"]);
        if (!body.avatarDataUrl || body.avatarDataUrl.indexOf("data:image/") !== 0) return json_({ ok: false, error: "No valid photo provided." });
        if (body.avatarDataUrl.length > 45000) return json_({ ok: false, error: "Photo is too large after processing — please try a different photo." });
        const avatarState = getState_();
        const avatarRoom = avatarState.rooms.find(function (r) { return r.id === body.roomId; });
        if (!avatarRoom) return json_({ ok: false, error: "Room not found." });
        avatarRoom.avatarUrl = body.avatarDataUrl;
        setState_(avatarState);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ROOM_AVATAR_UPDATED",
          location: avatarRoom.name, description: body.username + " updated the profile photo for " + avatarRoom.name,
        });
        return json_({ ok: true, state: withStockView_(avatarState) });
      }

      case "startRoom": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const roomPre = state0.rooms.filter(function (r) { return r.id === body.roomId; })[0];
        const wantsBirthday = !!body.birthday && !(roomPre && roomPre.status === "active");
        const birthdayItem = wantsBirthday ? ensureBirthdayItem_(state0) : null; // seeds the menu item if missing
        const result = bizStartRoom_(state0, body.roomId, body.rateMode, { birthday: wantsBirthday });
        let finalState = result.state;
        if (result.ok) {
          setState_(result.state);
          const room = result.state.rooms.find((r) => r.id === body.roomId);
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_STARTED",
            location: room ? room.name : body.roomId, shiftId: result.state.activeShiftId,
            description: (room ? room.name : body.roomId) + " session started" + (room && room.isBirthday ? " [BIRTHDAY]" : "") + (room && room.rateMode ? " (" + room.rateMode + " @ " + room.hourlyRate + " EGP/hr)" : ""),
          });
          // Birthday: put 1x the decoration on the check through the normal add-order path.
          if (room && room.isBirthday && birthdayItem) {
            const batches = readObjects_("Batches");
            const add = bizAddOrder_(getState_(), batches, body.roomId, birthdayItem.id, 1);
            if (add.ok) {
              setState_(add.state);
              add.touchedBatchIds.forEach(function (id) {
                const b = batches.find(function (x) { return x.id === id; });
                if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
              });
              (add.newBatches || []).forEach(function (nb) { appendObject_("Batches", nb); });
              finalState = add.state;
              logActivity_({
                actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_ADDED",
                location: room.name, shiftId: add.state.activeShiftId,
                description: "Added 1x " + birthdayItem.name + " to " + room.name + " (Birthday session)",
                before: { qty: 0 }, after: { qty: 1 },
              });
            }
          }
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(finalState) });
      }
      case "nextKotNumber": {
        requireRole_(body.username, ["admin", "cashier"]);
        if (!body.shiftId) return json_({ ok: false, error: "No active shift" });
        const num = bizNextKotNumber_(body.shiftId);
        if (num === null) return json_({ ok: false, error: "Shift not found" });
        return json_({ ok: true, number: num });
      }

      case "extendRoomTime": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const result = bizExtendRoomTime_(state0, body.roomId, body.deltaSec, roleForUsername_(body.username) === "admin");
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        const after = result.state.rooms.find((r) => r.id === body.roomId);
        const deltaSecNum = Number(body.deltaSec) || 0;
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_TIME_EXTENDED",
          location: before ? before.name : body.roomId, shiftId: result.state.activeShiftId,
          description: (before ? before.name : body.roomId) + " time " + (deltaSecNum > 0 ? "extended by +" : "reduced by -") + Math.round(Math.abs(deltaSecNum) / 60) + " min",
          before: { timeAdjustmentSec: before ? before.timeAdjustmentSec : 0 },
          after: { timeAdjustmentSec: after ? after.timeAdjustmentSec : 0 },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "switchRateMode": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const result = bizSwitchRateMode_(state0, body.roomId, body.newMode);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_TIME_EXTENDED",
          location: before ? before.name : body.roomId, shiftId: result.state.activeShiftId,
          description: (before ? before.name : body.roomId) + " switched rate mode to " + body.newMode,
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "transferOrderItem": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const result = bizTransferOrderItem_(state0, body.sourceRoomId, body.targetRoomId, body.menuItemId, body.qty);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ORDER_ITEM_TRANSFERRED",
          location: result.sourceRoomName + " → " + result.targetRoomName, shiftId: result.state.activeShiftId,
          description: result.qty + "x " + result.itemName + " (" + result.transferValue.toFixed(2) + " EGP) moved from " + result.sourceRoomName + " to " + result.targetRoomName + " by " + body.username,
          before: { room: result.sourceRoomName, orders: result.beforeSourceOrders, targetRoom: result.targetRoomName, targetOrders: result.beforeTargetOrders },
          after: { room: result.sourceRoomName, orders: result.afterSourceOrders, targetRoom: result.targetRoomName, targetOrders: result.afterTargetOrders },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "reopenSession": {
        requireRole_(body.username, ["admin"]);
        const session = readSessions_().find(function (s) { return s.id === body.sessionId; });
        if (!session) return json_({ ok: false, error: "Check not found." });
        const state0 = getState_();
        const result = bizReopenSession_(state0, session, body.username);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        deleteObjectById_("Sessions", session.id);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "CHECK_REOPENED",
          location: session.roomName, shiftId: result.state.activeShiftId,
          description: body.username + " reopened check #" + session.orderNumber + " (" + session.roomName + ") for correction — original total " + Number(session.total).toFixed(2) + " EGP",
          // The Reopen Check Audit report (Reports page) matches this
          // entry up with the eventual CHECK_REOPEN_RESOLVED entry (if
          // any) by before.sessionId, so it can show both the original
          // amount and, once the check is closed out again, the
          // corrected amount/variance/item changes.
          before: { sessionId: session.id, orderNumber: session.orderNumber, roomName: session.roomName, total: session.total, orders: session.orders, endedAt: session.endedAt },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      // Admin-only: re-assigns an already-closed order/check to a
      // different shift (and therefore business day). Moves endedAt
      // along with shiftId — one second before the TARGET shift's close
      // time if it's already closed, mirroring Backdated Expenses'
      // convention. Recalculates BOTH the source and target shift's
      // expected cash/discrepancy immediately if either is closed.
      case "moveSessionToShift": {
        requireRole_(body.username, ["admin"]);
        if (!body.sessionId) return json_({ ok: false, error: "No order selected." });
        if (!body.targetShiftId) return json_({ ok: false, error: "Select a target shift." });
        const msSession = readSessions_().find(function (s) { return s.id === body.sessionId; });
        if (!msSession) return json_({ ok: false, error: "Order not found." });
        const msShifts = readObjects_("Shifts");
        const msTargetShift = msShifts.find(function (sh) { return sh.id === body.targetShiftId; });
        if (!msTargetShift) return json_({ ok: false, error: "Target shift not found." });
        if (msTargetShift.id === msSession.shiftId) return json_({ ok: false, error: "This order is already on that shift." });
        const msSourceShift = msSession.shiftId ? (msShifts.find(function (sh) { return sh.id === msSession.shiftId; }) || null) : null;

        const msNewEndedAt = msTargetShift.closedAt ? msTargetShift.closedAt - 1000 : Date.now();
        const msBefore = { shiftId: msSession.shiftId, endedAt: msSession.endedAt };
        updateObjectById_("Sessions", msSession.id, { shiftId: msTargetShift.id, endedAt: msNewEndedAt });

        const msFreshSessions = readSessions_();
        const msFreshLedger = readObjects_("Ledger");
        let msSourceRecalculated = null;
        let msTargetRecalculated = null;
        if (msSourceShift && msSourceShift.closedAt) {
          const msR1 = bizRecalculateClosedShift_(msFreshSessions, msFreshLedger, msSourceShift);
          if (msR1.ok) {
            updateObjectById_("Shifts", msSourceShift.id, { expectedCash: msR1.after.expectedCash, discrepancy: msR1.after.discrepancy });
            msSourceRecalculated = msR1.after;
          }
        }
        if (msTargetShift.closedAt) {
          const msR2 = bizRecalculateClosedShift_(msFreshSessions, msFreshLedger, msTargetShift);
          if (msR2.ok) {
            updateObjectById_("Shifts", msTargetShift.id, { expectedCash: msR2.after.expectedCash, discrepancy: msR2.after.discrepancy });
            msTargetRecalculated = msR2.after;
          }
        }

        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "ORDER_MOVED_SHIFT", shiftId: msTargetShift.id,
          description: "Admin " + body.username + " moved Order " + msSession.id + " (" + msSession.roomName + ", " + Number(msSession.total).toFixed(2) + " EGP) from Shift " +
            (msSourceShift ? "#" + msSourceShift.id : "(none)") + " to Shift #" + msTargetShift.id + " on " + formatDateLabel_(msNewEndedAt),
          before: msBefore, after: { shiftId: msTargetShift.id, endedAt: msNewEndedAt },
        });
        return json_({
          ok: true,
          session: Object.assign({}, msSession, { shiftId: msTargetShift.id, endedAt: msNewEndedAt }),
          sourceRecalculated: msSourceRecalculated, targetRecalculated: msTargetRecalculated,
          state: withStockView_(getState_()),
        });
      }

      case "pauseRoom": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const result = bizPauseRoom_(state0, body.roomId);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_PAUSED",
          location: before ? before.name : body.roomId, shiftId: result.state.activeShiftId,
          description: (before ? before.name : body.roomId) + " session paused",
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }
      case "resumeRoom": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const before = state0.rooms.find((r) => r.id === body.roomId);
        const result = bizResumeRoom_(state0, body.roomId);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_RESUMED",
          location: before ? before.name : body.roomId, shiftId: result.state.activeShiftId,
          description: (before ? before.name : body.roomId) + " session resumed",
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }
      // Admin-only -- matches the Wasted/Marketing table itself being
      // hidden from cashiers in the UI (Rooms.tsx). touchedBatchIds is
      // always empty now (see bizLogWasteMarketing_'s own comment: cogs
      // is read from room.cogsAccrued, not re-consumed), so
      // writeBatchesBack_ below is a no-op, kept only for symmetry with
      // every other handler that calls it.
      case "logWasteMarketing": {
        requireRole_(body.username, ["admin"]);
        const batches = readObjects_("Batches");
        const result = bizLogWasteMarketing_(getState_(), batches, body.roomId, body.reason, body.note);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        writeBatchesBack_(batches, result.touchedBatchIds);
        // Always record — even if the calculated ingredient cost happens
        // to be exactly zero (unconfigured ingredient costs, a genuine
        // freebie, etc.), the admin still needs the audit record itself:
        // what was wasted, who logged it, when, and why. Silently
        // skipping the write here was the actual bug — the room cleared
        // successfully, giving the illusion the whole thing worked, but
        // nothing ever reached the Ledger for Reports to show.
        appendObject_("Ledger", {
          id: newId_("ledg"), ts: Date.now(), amount: result.cogs, direction: "outflow", type: "manualAdjustment",
          category: "Marketing / Waste Expense",
          description: result.items.map((i) => i.qty + "x " + i.name).join(", ") + " — Reason: " + result.reasonLabel + (result.note ? " (" + result.note + ")" : "") + " — Retail value: " + result.retailValue.toFixed(2) + " EGP",
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
          paidFromDrawer: false, shiftId: result.state.activeShiftId, materialId: null, qty: null, unitCost: null, paymentSource: null,
        });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "WASTE_MARKETING_LOGGED",
          location: "Wasted / Marketing", shiftId: result.state.activeShiftId,
          description: result.items.map((i) => i.qty + "x " + i.name).join(", ") + " — " + result.reasonLabel + " — " + result.cogs.toFixed(2) + " EGP" +
            " ingredient cost (retail value " + result.retailValue.toFixed(2) + " EGP" + ", not counted as revenue)",
          after: { items: result.items, cogs: result.cogs, retailValue: result.retailValue, reason: result.reason, note: result.note },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "endRoom": {
        requireRole_(body.username, ["admin", "cashier"]);
        const batches = readObjects_("Batches");
        const roomBefore = getState_().rooms.find(function (r) { return r.id === body.roomId; });
        const result = bizEndRoom_(getState_(), batches, body.roomId, body.splitBill, body.paymentMethod, body.cashAmount, body.secondaryAmount, body.frozenAt, {
          timeDiscountType: body.timeDiscountType, timeDiscountValue: body.timeDiscountValue,
          ordersDiscountType: body.ordersDiscountType, ordersDiscountValue: body.ordersDiscountValue,
        }, body.timeSplitOverride);
        if (result.error) {
          return json_({ session: null, error: result.error, state: withStockView_(result.state) });
        }
        if (result.session) {
          setState_(result.state);
          appendSessionRow_(result.session);
          result.touchedBatchIds.forEach(function (id) {
            const b = batches.find(function (x) { return x.id === id; });
            if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
          });
          // Log the sale in the permanent ledger.
          appendObject_("Ledger", {
            id: newId_("ledg"), ts: result.session.endedAt, amount: result.session.total, direction: "inflow",
            type: "sale", category: "Room Sale", description: result.session.roomName + " checkout",
            supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
            paidFromDrawer: result.session.cashAmount > 0, shiftId: result.session.shiftId,
            materialId: null, qty: null, unitCost: null,
          });
          if (result.timeSplitAdjustment) {
            logActivity_({
              actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SESSION_TIME_SPLIT_ADJUSTED",
              location: result.session.roomName, shiftId: result.session.shiftId,
              description: result.session.roomName + " time billing manually split by " + body.username + ": " +
                result.timeSplitAdjustment.singleHours + "h" + result.timeSplitAdjustment.singleMinutes + "m Single + " +
                result.timeSplitAdjustment.multiHours + "h" + result.timeSplitAdjustment.multiMinutes + "m Multi — " +
                result.timeSplitAdjustment.originalTimeCost.toFixed(2) + " EGP → " + result.timeSplitAdjustment.adjustedTimeCost.toFixed(2) + " EGP",
              before: { timeCost: result.timeSplitAdjustment.originalTimeCost, rateMode: roomBefore ? roomBefore.rateMode : null, rateSegments: roomBefore ? roomBefore.rateSegments : [] },
              after: {
                timeCost: result.timeSplitAdjustment.adjustedTimeCost,
                singleHours: result.timeSplitAdjustment.singleHours, singleMinutes: result.timeSplitAdjustment.singleMinutes, singleRate: result.timeSplitAdjustment.singleRate,
                multiHours: result.timeSplitAdjustment.multiHours, multiMinutes: result.timeSplitAdjustment.multiMinutes, multiRate: result.timeSplitAdjustment.multiRate,
              },
            });
          }
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username),
            actionType: body.splitBill ? "CHECKOUT_SPLIT_BILL" : "CHECKOUT",
            location: result.session.roomName, shiftId: result.session.shiftId,
            description: result.session.roomName + " checked out — " + result.session.total.toFixed(2) + " EGP" + " (" + result.session.paymentMethod + ")",
            before: { orders: result.session.orders },
            after: {
              total: result.session.total, cogs: result.session.cogs,
              cashAmount: result.session.cashAmount, visaAmount: result.session.visaAmount, instapayAmount: result.session.instapayAmount,
            },
          });
          // This room was reopened (see bizReopenSession_) and is now
          // being closed out again — log the actual outcome of that
          // correction: original total vs. the newly-charged total,
          // the variance, and an item-level diff. This is what lets
          // the Reopen Check Audit report (Reports page) show a real
          // before/after instead of just "was reopened" with no
          // resolution. roomBefore was read before bizEndRoom_ reset
          // the room, so its reopenedFrom snapshot (if any) is intact.
          if (roomBefore && roomBefore.reopenedFrom) {
            const resolution = computeReopenResolution_(roomBefore.reopenedFrom, result.session, result.timeSplitAdjustment);
            logActivity_({
              actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "CHECK_REOPEN_RESOLVED",
              location: result.session.roomName, shiftId: result.session.shiftId,
              description: "Check #" + resolution.before.orderNumber + " → #" + resolution.after.orderNumber + " (" + result.session.roomName + "): reopened by " +
                resolution.before.reopenedBy + ", reclosed by " + body.username + " — " + resolution.before.total.toFixed(2) + " EGP → " + resolution.after.total.toFixed(2) +
                " EGP (" + (resolution.after.variance >= 0 ? "+" : "") + resolution.after.variance.toFixed(2) + " EGP)" + (resolution.after.changes.length ? ": " + resolution.after.changes.join(", ") : ""),
              before: resolution.before,
              after: resolution.after,
            });
          }
        }
        return json_({ session: result.session, state: withStockView_(result.state) });
      }

      case "endRoomAsStaffOrder": {
        requireRole_(body.username, ["admin", "cashier"]);
        const staffResult = bizEndRoomAsStaffOrder_(getState_(), body.roomId, body.staffName, body.frozenAt);
        if (!staffResult.ok) return json_({ ok: false, error: staffResult.error, state: withStockView_(staffResult.state) });
        setState_(staffResult.state);
        staffResult.staffOrder.processedBy = body.username;
        appendObject_("StaffOrders", {
          id: staffResult.staffOrder.id, ts: staffResult.staffOrder.ts, staffName: staffResult.staffOrder.staffName,
          items: JSON.stringify(staffResult.staffOrder.items), totalAmount: staffResult.staffOrder.totalAmount,
          cogs: staffResult.staffOrder.cogs, processedBy: body.username, shiftId: staffResult.staffOrder.shiftId,
        });
        appendObject_("Ledger", {
          id: newId_("ledg"), ts: staffResult.staffOrder.ts, amount: staffResult.staffOrder.totalAmount, direction: "outflow",
          type: "manualAdjustment", category: "Staff Consumption Expense",
          description: staffResult.staffOrder.staffName + " — " + staffResult.staffOrder.items.length + " item(s) (from room checkout)",
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
          paidFromDrawer: false, shiftId: staffResult.staffOrder.shiftId, materialId: null, qty: null, unitCost: null,
        });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STAFF_ORDER_LOGGED",
          shiftId: staffResult.staffOrder.shiftId,
          description: "Room closed as staff order for " + staffResult.staffOrder.staffName + " — " + staffResult.staffOrder.totalAmount.toFixed(2) + " EGP (excluded from revenue)",
        });
        return json_({ ok: true, staffOrder: staffResult.staffOrder, state: withStockView_(staffResult.state) });
      }

      case "addOrder": {
        requireRole_(body.username, ["admin", "cashier"]);
        const batches = readObjects_("Batches");
        const stateBefore = getState_();
        const roomBefore = stateBefore.rooms.find((r) => r.id === body.roomId);
        const modKey = (body.modifiers || []).slice().sort().join("\u0001");
        const qtyBefore = roomBefore ? (roomBefore.orders.find((o) => o.menuItemId === body.menuItemId && (o.modifiers || []).slice().sort().join("\u0001") === modKey) || {}).qty || 0 : 0;
        const result = bizAddOrder_(stateBefore, batches, body.roomId, body.menuItemId, body.qty, body.modifiers);
        if (result.ok) {
          setState_(result.state);
          result.touchedBatchIds.forEach(function (id) {
            const b = batches.find(function (x) { return x.id === id; });
            if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
          });
          (result.newBatches || []).forEach(function (nb) { appendObject_("Batches", nb); });
          const roomAfter = result.state.rooms.find((r) => r.id === body.roomId);
          const lineAfter = roomAfter ? roomAfter.orders.find((o) => o.menuItemId === body.menuItemId && (o.modifiers || []).slice().sort().join("\u0001") === modKey) : null;
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_ADDED",
            location: roomAfter ? roomAfter.name : body.roomId, shiftId: result.state.activeShiftId,
            description: "Added " + body.qty + "x " + (lineAfter ? lineAfter.name : body.menuItemId) + ((body.modifiers && body.modifiers.length) ? " (" + body.modifiers.join(", ") + ")" : "") + " to " + (roomAfter ? roomAfter.name : body.roomId),
            before: { qty: qtyBefore }, after: { qty: lineAfter ? lineAfter.qty : null },
          });
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
      }
      case "setOrderLineQty": {
        requireRole_(body.username, ["admin", "cashier"]);
        const batches = readObjects_("Batches");
        const stateBefore = getState_();
        const roomBefore = stateBefore.rooms.find((r) => r.id === body.roomId);
        const lineBefore = roomBefore ? roomBefore.orders.find((o) => o.menuItemId === body.menuItemId) : null;
        const result = bizSetOrderLineQty_(stateBefore, batches, body.roomId, body.menuItemId, body.qty);
        if (result.ok) {
          setState_(result.state);
          result.touchedBatchIds.forEach(function (id) {
            const b = batches.find(function (x) { return x.id === id; });
            if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
          });
          (result.newBatches || []).forEach(function (nb) { appendObject_("Batches", nb); });
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_QTY_CHANGED",
            location: roomBefore ? roomBefore.name : body.roomId, shiftId: result.state.activeShiftId,
            description: (lineBefore ? lineBefore.name : body.menuItemId) + " qty changed to " + body.qty + " on " + (roomBefore ? roomBefore.name : body.roomId),
            before: { qty: lineBefore ? lineBefore.qty : null }, after: { qty: body.qty },
          });
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
      }
      case "setOrderLineNote": {
        requireRole_(body.username, ["admin", "cashier"]);
        const stateBefore = getState_();
        const roomBefore = stateBefore.rooms.find((r) => r.id === body.roomId);
        const lineBefore = roomBefore ? roomBefore.orders.find((o) => o.menuItemId === body.menuItemId) : null;
        const result = bizSetOrderLineNote_(stateBefore, body.roomId, body.menuItemId, body.notes);
        if (result.ok) {
          setState_(result.state);
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_NOTE_SET",
            location: roomBefore ? roomBefore.name : body.roomId, shiftId: result.state.activeShiftId,
            description: "Note set on " + (lineBefore ? lineBefore.name : body.menuItemId) + ": \"" + (body.notes || "") + "\"",
            before: { notes: lineBefore ? (lineBefore.notes || "") : "" }, after: { notes: body.notes || "" },
          });
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
      }

      case "markOrdersPrintedToKitchen": {
        requireRole_(body.username, ["admin", "cashier"]);
        const stateBefore2 = getState_();
        const result2 = bizMarkOrdersPrintedToKitchen_(stateBefore2, body.roomId, body.menuItemIds);
        if (result2.ok) setState_(result2.state);
        return json_({ ok: result2.ok, error: result2.error || null, state: withStockView_(result2.state) });
      }

      case "transferZone": {
        requireRole_(body.username, ["admin", "cashier"]);
        const result = bizTransferZone_(getState_(), body.sourceId, body.targetId, body.rateMode);
        if (result.ok) {
          setState_(result.state);
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SESSION_TRANSFERRED",
            location: result.roomName + " -> " + result.tableName, shiftId: result.state.activeShiftId,
            description: result.roomName + " transferred to " + result.tableName +
              (result.roomCharge > 0 ? " (" + result.roomCharge.toFixed(2) + " EGP" + " frozen room charge, " + result.durationSec + "s elapsed)" : "") +
              (result.targetZone === "room" ? " — started " + body.rateMode : ""),
            before: { source: result.roomName, durationSec: result.durationSec },
            after: { target: result.tableName, roomCharge: result.roomCharge, rateMode: result.targetZone === "room" ? body.rateMode : null },
          });
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
      }

      case "logSplitInterfaceOpened": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const source = state0.rooms.find((r) => r.id === body.roomId);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SPLIT_INTERFACE_OPENED",
          location: source ? source.name : body.roomId, shiftId: state0.activeShiftId,
          description: "Split interface opened for " + (source ? source.name : body.roomId),
        });
        return json_({ ok: true });
      }

      case "splitBill": {
        requireRole_(body.username, ["admin", "cashier"]);
        const batches = readObjects_("Batches");
        const result = bizSplitBill_(getState_(), batches, body.roomId, body.mode, body.items, body.customAmount, body.paymentMethod, body.cashAmount, body.secondaryAmount, {
          discountType: body.discountType, discountValue: body.discountValue,
        });
        if (!result.ok) {
          return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        }
        setState_(result.state);
        writeBatchesBack_(batches, result.touchedBatchIds);
        appendSessionRow_(result.splitSession);
        appendObject_("Ledger", {
          id: newId_("ledg"), ts: result.splitSession.endedAt, amount: result.splitSession.total, direction: "inflow",
          type: "sale", category: "Split Payment", description: result.splitSession.roomName + " split payment",
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
          paidFromDrawer: result.splitSession.cashAmount > 0, shiftId: result.splitSession.shiftId,
          materialId: null, qty: null, unitCost: null,
        });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SESSION_SPLIT",
          location: result.splitSession.roomName, shiftId: result.splitSession.shiftId,
          description: "Split payment of " + result.splitSession.total.toFixed(2) + " EGP" + " (" + body.mode + ", " + body.paymentMethod + ")",
          after: { total: result.splitSession.total, mode: body.mode, paymentMethod: body.paymentMethod },
        });
        return json_({ ok: true, session: result.splitSession, state: withStockView_(result.state) });
      }

      case "addMenuItem": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        state.menu = state.menu.concat([body.item]);
        setState_(state);
        return json_({ state: withStockView_(state) });
      }
      case "updateMenuItem": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        const before = state.menu.find((x) => x.id === body.id);
        state.menu = state.menu.map((x) => (x.id === body.id ? Object.assign({}, x, body.patch) : x));
        setState_(state);
        if (before && body.patch && typeof body.patch.price === "number" && body.patch.price !== before.price) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "MENU_PRICE_CHANGED",
            description: before.name + " price changed from " + before.price + " EGP to " + body.patch.price + " EGP",
            before: { price: before.price }, after: { price: body.patch.price },
          });
        }
        return json_({ state: withStockView_(state) });
      }
      case "deleteMenuItem": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        state.menu = state.menu.filter((x) => x.id !== body.id);
        setState_(state);
        return json_({ state: withStockView_(state) });
      }
      case "setActualCash": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state = bizSetActualCash_(getState_(), body.amount);
        setState_(state);
        return json_({ state: withStockView_(state) });
      }
      case "openShift": {
        const role = requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const geoErr = checkGeofence_(state0, body.lat, body.lng);
        if (geoErr) {
          logActivity_({
            actorUsername: body.username, actorRole: role, actionType: "GEOFENCE_DENIED",
            description: "Blocked shift START — " + geoErr + (typeof body.lat === "number" ? " (" + body.lat + "," + body.lng + ")" : " (no location)"),
          });
          return json_({ ok: false, error: geoErr, state: withStockView_(state0) });
        }
        // Business-day grouping (8 AM -> 8 AM cycle): a shift opened after
        // the current business day's cycle ended starts a NEW business day;
        // the old one is closed and totalled automatically. Shifts opened
        // within the same cycle share one day.
        if (state0.businessDayId && !state0.activeShiftId) {
          const staleBd = readObjects_("BusinessDays").filter(function (b) { return b.id === state0.businessDayId; })[0];
          if (staleBd && businessDayLabelForTs_(staleBd.openedAt) !== businessDayLabelForTs_(Date.now())) {
            const rolled = bizCloseBusinessDay_(state0, readSessions_(), readShifts_(), readObjects_("Ledger"), "auto (8 AM rollover)");
            if (rolled.ok) {
              logActivity_({ actorUsername: body.username, actorRole: role, actionType: "BUSINESS_DAY_CLOSED", description: "Business day auto-closed at the 8 AM cycle — " + rolled.totalRevenue.toFixed(2) + " EGP revenue across " + rolled.shiftCount + " shift(s)" });
            }
          }
        }
        const result = bizOpenShift_(state0, body.username, body.openingBalance, body.lat, body.lng);
        let orphaned = null;
        if (result.ok) {
          setState_(result.state);
          logActivity_({
            actorUsername: body.username, actorRole: role, actionType: "START_SHIFT",
            shiftId: result.state.activeShiftId,
            description: body.username + " started a shift (opening " + (body.openingBalance || 0).toFixed(2) + " EGP)",
            after: { openingBalance: body.openingBalance, lat: body.lat, lng: body.lng },
          });
          const found = bizFindOrphanedSessions_(readSessions_(), readObjects_("Ledger"));
          if (found.count > 0) {
            orphaned = { count: found.count, sessionsCount: found.orphanedSessions.length, expensesCount: found.orphanedExpenses.length, total: found.sessionsTotal + found.expensesTotal };
          }
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state), orphaned: orphaned });
      }

      case "attachOrphanedToShift": {
        // Admin+cashier, not admin-only: the Gatekeeper (the mandatory,
        // cashier-only shift-open screen) surfaces this exact same
        // prompt, and a cashier needs to be able to confirm it there.
        const attachRole = requireRole_(body.username, ["admin", "cashier"]);
        const attachState0 = getState_();
        if (!attachState0.activeShiftId) return json_({ ok: false, error: "No active shift to attach these to." });
        const attachFound = bizAttachOrphanedToShift_(readSessions_(), readObjects_("Ledger"), attachState0.activeShiftId);
        if (attachFound.count > 0) {
          logActivity_({
            actorUsername: body.username, actorRole: attachRole, actionType: "ORPHANED_ORDERS_RECONCILED", shiftId: attachState0.activeShiftId,
            description: body.username + " attached " + attachFound.orphanedSessions.length + " unassigned check(s) and " + attachFound.orphanedExpenses.length + " unassigned expense(s) (" + (attachFound.sessionsTotal + attachFound.expensesTotal).toFixed(2) + " EGP) to the current shift",
            after: { sessionIds: attachFound.orphanedSessions.map(function (s) { return s.id; }), expenseIds: attachFound.orphanedExpenses.map(function (l) { return l.id; }), total: attachFound.sessionsTotal + attachFound.expensesTotal },
          });
        }
        return json_({ ok: true, count: attachFound.count, total: attachFound.sessionsTotal + attachFound.expensesTotal, state: withStockView_(getState_()) });
      }
      case "endShift": {
        // Admins can end any shift; a cashier can end only the shift they
        // opened themselves (owner decision: cashiers open AND close shifts).
        const role = requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        if (!state0.activeShiftId) {
          return json_({ ok: false, error: "There is no open shift to end.", state: withStockView_(state0) });
        }
        const geoErr = checkGeofence_(state0, body.lat, body.lng);
        if (geoErr) {
          logActivity_({
            actorUsername: body.username, actorRole: role, actionType: "GEOFENCE_DENIED",
            shiftId: state0.activeShiftId,
            description: "Blocked shift END — " + geoErr + (typeof body.lat === "number" ? " (" + body.lat + "," + body.lng + ")" : " (no location)"),
          });
          return json_({ ok: false, error: geoErr, state: withStockView_(state0) });
        }
        const shiftIdBefore = state0.activeShiftId;
        const ledger = readObjects_("Ledger");
        const result = bizCloseActiveShift_(state0, readSessions_(), ledger, readShifts_(), body.actualCash, false, body.lat, body.lng);
        if (result.ok) {
          setState_(result.state);
          const closed = result.closedShift;
          logActivity_({
            actorUsername: body.username, actorRole: role, actionType: "END_SHIFT", shiftId: shiftIdBefore,
            description: body.username + " ended shift — expected " + (closed ? closed.expectedCash.toFixed(2) : "?") + " EGP, counted " + (closed ? closed.closingActualCash.toFixed(2) : "?") + " EGP",
            after: closed ? { expectedCash: closed.expectedCash, closingActualCash: closed.closingActualCash, discrepancy: closed.discrepancy, lat: body.lat, lng: body.lng } : null,
          });
        }
        // Z-report for THIS shift only, returned beside the redacted state.
        let zReport = null;
        if (result.ok && result.closedShift) {
          zReport = {
            shift: readShifts_().filter(function (sh) { return sh.id === shiftIdBefore; })[0],
            sessions: readSessions_().filter(function (s) { return s.shiftId === shiftIdBefore; }),
            ledger: readObjects_("Ledger").filter(function (l) { return l.shiftId === shiftIdBefore; }),
          };
        }
        return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state), zReport: zReport });
      }

      case "saveDailyReconciliation": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        if (!state.activeShiftId) return json_({ ok: false, error: "No active shift — open a shift before recording a reconciliation." });
        const sessions = readSessions_();
        const ledger = readObjects_("Ledger");
        const record = bizBuildShiftReconciliation_(sessions, ledger, state.activeShiftId, body.actualCash, body.instapayTotal, body.visaTotal, body.username);
        appendObject_("DailyReconciliations", record);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "DAILY_RECONCILIATION_SAVED", shiftId: state.activeShiftId,
          description: body.username + " recorded a shift reconciliation" +
            " — expected " + record.expectedCash.toFixed(2) + " EGP, counted " + record.actualCash.toFixed(2) + " EGP" +
            (record.variance >= 0 ? " (+" + record.variance.toFixed(2) + " over)" : " (" + record.variance.toFixed(2) + " short)"),
        });
        return json_({ ok: true, record: record });
      }

      case "getDailyReconciliationHistory": {
        requireRole_(body.username, ["admin"]);
        const records = readObjects_("DailyReconciliations").sort(function (a, b) { return b.recordedAt - a.recordedAt; });
        return json_({ ok: true, records: records });
      }

      case "recalculateClosedShift": {
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "RECALCULATE") return json_({ ok: false, error: "Type RECALCULATE exactly to confirm." });
        const recalcAuth = login_(body.username, body.password);
        if (!recalcAuth.ok || recalcAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was changed." });
        const recalcShifts = readObjects_("Shifts");
        const recalcShift = recalcShifts.find(function (sh) { return sh.id === body.shiftId; });
        const recalcResult = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), recalcShift);
        if (!recalcResult.ok) return json_(recalcResult);
        updateObjectById_("Shifts", body.shiftId, { expectedCash: recalcResult.after.expectedCash, discrepancy: recalcResult.after.discrepancy });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "SHIFT_RECALCULATED", shiftId: body.shiftId,
          description: body.username + " recalculated closed shift " + body.shiftId +
            " — expected cash " + recalcResult.before.expectedCash.toFixed(2) + " → " + recalcResult.after.expectedCash.toFixed(2) + " EGP" +
            ", discrepancy " + recalcResult.before.discrepancy.toFixed(2) + " → " + recalcResult.after.discrepancy.toFixed(2) + " EGP",
          before: recalcResult.before, after: recalcResult.after,
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      // Admin-only correction of a CLOSED shift's counted cash. Needs the
      // admin password, typed confirmation, a written reason and the shift's
      // expected + old counted cash (guards against hitting the wrong shift).
      // The old/new values are written to the activity log for audit.
      case "correctShiftCash": {
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "CORRECT") return json_({ ok: false, error: "Type CORRECT exactly to confirm." });
        const ccAuth = login_(body.username, body.password);
        if (!ccAuth.ok || ccAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was changed." });
        const ccReason = String(body.reason || "").trim();
        if (ccReason.length < 5) return json_({ ok: false, error: "A written reason is required for the audit log." });
        const ccNew = Number(body.newClosingActualCash);
        if (!isFinite(ccNew) || ccNew < 0) return json_({ ok: false, error: "newClosingActualCash must be a number >= 0." });
        const ccShift = readObjects_("Shifts").filter(function (sh) { return sh.id === body.shiftId; })[0];
        if (!ccShift) return json_({ ok: false, error: "Shift not found." });
        if (!ccShift.closedAt) return json_({ ok: false, error: "That shift is still open — only closed shifts can be corrected." });
        if (Math.abs(Number(ccShift.expectedCash) - Number(body.expectedCashCheck)) > 0.01) {
          return json_({ ok: false, error: "Expected cash on this shift is " + Number(ccShift.expectedCash).toFixed(2) + ", not " + body.expectedCashCheck + " — wrong shift? Nothing was changed." });
        }
        if (Math.abs(Number(ccShift.closingActualCash) - Number(body.oldClosingActualCash)) > 0.01) {
          return json_({ ok: false, error: "Recorded counted cash is " + Number(ccShift.closingActualCash).toFixed(2) + ", not " + body.oldClosingActualCash + " — already corrected? Nothing was changed." });
        }
        const ccBefore = { closingActualCash: ccShift.closingActualCash, expectedCash: ccShift.expectedCash, discrepancy: ccShift.discrepancy };
        const ccAfter = { closingActualCash: ccNew, expectedCash: ccShift.expectedCash, discrepancy: Math.round((ccNew - Number(ccShift.expectedCash)) * 100) / 100 };
        updateObjectById_("Shifts", ccShift.id, { closingActualCash: ccAfter.closingActualCash, discrepancy: ccAfter.discrepancy });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "SHIFT_CASH_CORRECTED", shiftId: ccShift.id,
          description: body.username + " corrected counted cash of " + ccShift.cashierUsername + "'s closed shift " + ccShift.id +
            " from " + ccBefore.closingActualCash.toFixed(2) + " to " + ccNew.toFixed(2) + " EGP (discrepancy " +
            Number(ccBefore.discrepancy).toFixed(2) + " → " + ccAfter.discrepancy.toFixed(2) + " EGP). Reason: " + ccReason,
          before: ccBefore, after: ccAfter,
        });
        return json_({ ok: true, before: ccBefore, after: ccAfter, state: withStockView_(getState_()) });
      }

      // Admin-only: inserts an expense directly into an ALREADY-CLOSED
      // shift's expense log (not the active shift), then re-runs that
      // shift's expected-cash/discrepancy calculation so every
      // daily/monthly report, P&L view, and safe/cashbox figure
      // derived from it reflects the backdated cost from now on.
      case "submitBackdatedExpense": {
        requireRole_(body.username, ["admin"]);
        if (!body.itemName) return json_({ ok: false, error: "Item/expense description is required." });
        if (!body.targetShiftId) return json_({ ok: false, error: "Select which closed shift this expense belongs to." });
        // Optional Inventory Sync — same as handleSubmitExpense_'s own
        // block above; always admin-only here, so it injects stock
        // immediately, exactly like handleSubmitPurchase_'s backdated path.
        let bdMaterial = null;
        let bdQty = null;
        let bdUnitCost = null;
        let bdAmount;
        if (body.materialId) {
          bdMaterial = readObjects_("RawMaterials").find(function (m) { return m.id === body.materialId; });
          if (!bdMaterial) return json_({ ok: false, error: "Material not found." });
          bdQty = Number(body.qty);
          bdUnitCost = Number(body.unitCost);
          if (!(bdQty > 0)) return json_({ ok: false, error: "Enter a valid quantity for the selected material." });
          if (!(bdUnitCost > 0)) return json_({ ok: false, error: "Enter a valid unit price for the selected material." });
          bdAmount = bdQty * bdUnitCost;
        } else {
          if (!body.amount) return json_({ ok: false, error: "Amount is required." });
          bdAmount = Number(body.amount);
        }
        const bdShifts = readObjects_("Shifts");
        const bdShift = bdShifts.find(function (sh) { return sh.id === body.targetShiftId; });
        if (!bdShift) return json_({ ok: false, error: "Shift not found." });
        if (!bdShift.closedAt) return json_({ ok: false, error: "That shift is still open — use the normal expense form instead, not backdating." });
        const bdPaymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
        let bdPaymentSource = null;
        if (bdPaymentStatus === "paid") {
          const bdValidSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
          if (bdValidSources.indexOf(body.paymentSource) === -1) return json_({ ok: false, error: "Select a payment source." });
          bdPaymentSource = body.paymentSource;
        }
        // Monthly Payment is always monthly scope on its own, never tied
        // to the target (closed) shift's drawer -- same forcing rule as
        // every other entry-creation point.
        const bdExpenseScope = bdPaymentSource === "monthly_payment" ? "monthly" : "daily_shift";
        const bdResolvedShiftId = bdExpenseScope === "monthly" ? null : bdShift.id;
        let bdReceiptUrl = null;
        if (body.receiptBase64) {
          try {
            bdReceiptUrl = uploadReceipt_(body.receiptBase64, body.receiptMimeType, "receipt-" + Date.now() + ".jpg");
          } catch (err) {
            return json_({ ok: false, error: "Receipt upload failed: " + String(err) });
          }
        }
        // One second before the shift actually closed, so it sorts as
        // having happened DURING that shift for every ts-ordered view
        // and date-range report — never "now", which would misfile it
        // into today's numbers instead of the historical day it
        // belongs to.
        const bdTs = bdShift.closedAt - 1000;
        const bdEntry = {
          id: newId_("ledg"), ts: bdTs, amount: bdAmount, direction: "outflow", type: "midShiftPurchase",
          category: body.category || "Expense", description: body.itemName + (body.notes ? " — " + body.notes : "") + " (backdated)",
          supplierId: body.supplierId || null, staffUsername: body.username, status: "approved",
          receiptUrl: bdReceiptUrl, paidFromDrawer: bdPaymentStatus === "paid" && bdPaymentSource === "cash_drawer",
          shiftId: bdResolvedShiftId, materialId: body.materialId || null, qty: bdQty, unitCost: bdUnitCost,
          paymentSource: bdPaymentSource, paymentStatus: bdPaymentStatus, backdated: true, expenseScope: bdExpenseScope,
          // Bound to the TARGET shift's own business day (see
          // expenseDateForShift_), not recomputed from its close time —
          // this is what makes it show up under the exact historical day
          // it's meant to belong to.
          expenseDate: expenseDateForShift_(bdShift.id, bdTs),
        };
        appendObject_("Ledger", bdEntry);
        if (bdMaterial) {
          appendObject_("Batches", {
            id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null,
            qtyPurchased: bdQty, qtyRemaining: bdQty, unitCost: bdUnitCost, purchasedAt: bdTs,
            source: "dailyFresh", ledgerId: bdEntry.id,
          });
          updateObjectById_("RawMaterials", body.materialId, { unitCost: bdUnitCost, lastPurchaseCost: bdUnitCost });
        }
        // A Monthly Payment entry was never tied to bdResolvedShiftId in
        // the first place, so there's no shift drawer to recalculate.
        const bdResult = bdResolvedShiftId ? bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), bdShift) : { ok: false };
        if (bdResult.ok) {
          updateObjectById_("Shifts", bdShift.id, { expectedCash: bdResult.after.expectedCash, discrepancy: bdResult.after.discrepancy });
        }
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "BACKDATED_EXPENSE_LOGGED", shiftId: bdShift.id,
          description: "Admin " + body.username + " added EGP " + bdAmount.toFixed(2) + " expense to closed Shift #" + bdShift.id + " on " + formatDateLabel_(bdShift.closedAt)
            + (bdMaterial ? " — " + bdQty + " " + bdMaterial.unit + " of " + bdMaterial.name + " added to stock" : ""),
          before: bdResult.ok ? bdResult.before : undefined,
          after: bdResult.ok ? Object.assign({}, bdResult.after, { entryId: bdEntry.id, amount: bdAmount, itemName: body.itemName }) : { entryId: bdEntry.id, amount: bdAmount, itemName: body.itemName },
        });
        return json_({ ok: true, entry: bdEntry, recalculated: bdResult.ok ? bdResult.after : null, state: withStockView_(getState_()) });
      }

      // Admin-only: edits the amount/category/description/payment
      // source -- and now the business-day date -- of an
      // already-recorded expense (normal or backdated). Never touches
      // ts/shiftId here: WHICH SHIFT'S DRAWER it hit stays exactly as
      // recorded; expenseDate is its own independent field precisely so
      // a misfiled REPORTING date can be corrected without disturbing
      // shift-level cash accounting. If the entry belongs to an
      // already-closed shift, immediately re-runs that shift's
      // expected-cash formula so its stored numbers stay truthful.
      case "editExpense": {
        requireRole_(body.username, ["admin"]);
        const editExpBefore = readObjects_("Ledger").find(function (l) { return l.id === body.id; });
        if (!editExpBefore) return json_({ ok: false, error: "Entry not found." });
        if (editExpBefore.type === "sale" || editExpBefore.type === "supplierPayment" || editExpBefore.type === "fixedMonthlyCost") {
          return json_({ ok: false, error: "This entry type can't be edited here." });
        }
        const editExpValidSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
        const editExpPatch = body.patch || {};
        const editExpSafePatch = {};
        if (editExpPatch.amount !== undefined) {
          const editExpAmt = Number(editExpPatch.amount);
          if (!editExpAmt || editExpAmt <= 0) return json_({ ok: false, error: "Amount must be greater than zero." });
          editExpSafePatch.amount = editExpAmt;
        }
        // A staff advance's category and payment source are fixed at
        // creation (flipping a Monthly Revenue advance to the drawer here
        // would leave it with paidFromDrawer but no shift) -- only
        // amount, description and date can change.
        const editExpIsAdvance = editExpBefore.type === "staffAdvance";
        if (editExpPatch.category !== undefined && !editExpIsAdvance) editExpSafePatch.category = editExpPatch.category;
        if (editExpPatch.description !== undefined) editExpSafePatch.description = editExpPatch.description;
        if (editExpPatch.paymentSource !== undefined && !editExpIsAdvance) {
          if (editExpValidSources.indexOf(editExpPatch.paymentSource) === -1) return json_({ ok: false, error: "Invalid payment source." });
          editExpSafePatch.paymentSource = editExpPatch.paymentSource;
          if (editExpBefore.paymentStatus !== "unpaid") {
            editExpSafePatch.paidFromDrawer = editExpPatch.paymentSource === "cash_drawer";
            // Switching an entry TO Monthly Payment always re-forces
            // monthly scope here too, same rule as every creation point.
            if (editExpPatch.paymentSource === "monthly_payment") editExpSafePatch.expenseScope = "monthly";
          }
        }
        if (editExpPatch.expenseDate !== undefined) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(editExpPatch.expenseDate)) return json_({ ok: false, error: "Date must be in YYYY-MM-DD format." });
          editExpSafePatch.expenseDate = editExpPatch.expenseDate;
        }
        updateObjectById_("Ledger", body.id, editExpSafePatch);
        const editExpAfter = Object.assign({}, editExpBefore, editExpSafePatch);
        let editExpRecalculated = null;
        if (editExpBefore.shiftId) {
          const editExpShift = readObjects_("Shifts").find(function (sh) { return sh.id === editExpBefore.shiftId; });
          if (editExpShift && editExpShift.closedAt) {
            const editExpResult = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), editExpShift);
            if (editExpResult.ok) {
              updateObjectById_("Shifts", editExpShift.id, { expectedCash: editExpResult.after.expectedCash, discrepancy: editExpResult.after.discrepancy });
              editExpRecalculated = editExpResult.after;
            }
          }
        }
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_EDITED", shiftId: editExpBefore.shiftId,
          description: "Admin " + body.username + " edited expense \"" + editExpBefore.description + "\"" +
            (editExpBefore.shiftId ? " (Shift #" + editExpBefore.shiftId + ")" : "") +
            (editExpSafePatch.amount !== undefined ? " — EGP " + Number(editExpBefore.amount).toFixed(2) + " -> EGP " + editExpSafePatch.amount.toFixed(2) : "") +
            (editExpSafePatch.expenseDate !== undefined ? " — moved from " + (editExpBefore.expenseDate || "unknown date") + " to " + editExpSafePatch.expenseDate : ""),
          before: editExpBefore, after: editExpAfter,
        });
        return json_({ ok: true, entry: editExpAfter, recalculated: editExpRecalculated });
      }

      // Admin-only: permanently removes an already-recorded expense
      // (normal or backdated). If it belonged to an already-closed
      // shift, that shift's expected-cash/discrepancy is immediately
      // recalculated without the deleted entry.
      case "deleteExpense": {
        requireRole_(body.username, ["admin"]);
        const delExpBefore = readObjects_("Ledger").find(function (l) { return l.id === body.id; });
        if (!delExpBefore) return json_({ ok: false, error: "Entry not found." });
        if (delExpBefore.type === "sale" || delExpBefore.type === "supplierPayment" || delExpBefore.type === "fixedMonthlyCost") {
          return json_({ ok: false, error: "This entry type can't be deleted here." });
        }
        // Same safety rule as deleting a normal purchase/fixed cost
        // (deletePurchase_/deleteFixedMonthlyCost): if this expense's
        // optional Inventory Sync batch has already been touched by a
        // sale/waste/etc, deleting it would either leave stock silently
        // inflated (batch kept, ledger gone) or make the batch's own
        // qtyRemaining impossible to account for. Block it instead.
        const delExpBatch = findLinkedBatch_(body.id);
        if (delExpBatch && !batchIsUntouched_(delExpBatch)) {
          const delExpUsed = Number(delExpBatch.qtyPurchased) - Number(delExpBatch.qtyRemaining);
          return json_({ ok: false, error: "Can't delete — " + delExpUsed + " of the " + delExpBatch.qtyPurchased + " added to stock has already been used in sales or waste. Nothing was changed." });
        }
        const delExpOk = deleteObjectById_("Ledger", body.id);
        if (delExpOk && delExpBatch) deleteObjectById_("Batches", delExpBatch.id);
        let delExpRecalculated = null;
        if (delExpOk && delExpBefore.shiftId) {
          const delExpShift = readObjects_("Shifts").find(function (sh) { return sh.id === delExpBefore.shiftId; });
          if (delExpShift && delExpShift.closedAt) {
            const delExpResult = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), delExpShift);
            if (delExpResult.ok) {
              updateObjectById_("Shifts", delExpShift.id, { expectedCash: delExpResult.after.expectedCash, discrepancy: delExpResult.after.discrepancy });
              delExpRecalculated = delExpResult.after;
            }
          }
        }
        if (delExpOk) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DELETED", shiftId: delExpBefore.shiftId,
            description: "Admin " + body.username + " deleted expense \"" + delExpBefore.description + "\" — EGP " + Number(delExpBefore.amount).toFixed(2) +
              (delExpBefore.shiftId ? " (Shift #" + delExpBefore.shiftId + ")" : ""),
            before: delExpBefore,
          });
        }
        return json_({ ok: delExpOk, recalculated: delExpRecalculated });
      }

      // Admin-only, password-confirmed data repair: recomputes
      // expenseDate for every Ledger entry whose CURRENT label (stored,
      // or derived from ts if never set) or CORRECTED label falls inside
      // [fromDate, toDate] -- the union catches both "sitting in the
      // wrong place and needs to move out" and "belongs here but is
      // mislabeled elsewhere" without having to scan the entire ledger
      // history on every run. See recomputeExpenseDate_ above for which
      // entry types are actually in scope.
      case "backfillExpenseDates": {
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "FIX DATES") return json_({ ok: false, error: 'Type FIX DATES exactly to confirm.' });
        const bfAuth = login_(body.username, body.password);
        if (!bfAuth.ok || bfAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was changed." });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(body.fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(body.toDate)) {
          return json_({ ok: false, error: "Pick a valid date range." });
        }
        const bfFrom = body.fromDate <= body.toDate ? body.fromDate : body.toDate;
        const bfTo = body.fromDate <= body.toDate ? body.toDate : body.fromDate;
        const bfShiftsById = {};
        readObjects_("Shifts").forEach(function (sh) { bfShiftsById[sh.id] = sh; });
        const corrections = [];
        readObjects_("Ledger").forEach(function (entry) {
          const currentLabel = entry.expenseDate || businessDayLabelForTs_(entry.ts);
          const corrected = recomputeExpenseDate_(entry, bfShiftsById);
          const currentInRange = currentLabel >= bfFrom && currentLabel <= bfTo;
          const correctedInRange = corrected && corrected >= bfFrom && corrected <= bfTo;
          if (!currentInRange && !correctedInRange) return;
          if (corrected && corrected !== entry.expenseDate) {
            updateObjectById_("Ledger", entry.id, { expenseDate: corrected });
            corrections.push({
              id: entry.id, description: entry.description, amount: entry.amount,
              shiftId: entry.shiftId || null, from: entry.expenseDate || null, to: corrected,
            });
          }
        });
        if (corrections.length) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DATES_BACKFILLED",
            description: "Admin " + body.username + " recalculated expense dates for " + corrections.length +
              " entr" + (corrections.length === 1 ? "y" : "ies") + " between " + bfFrom + " and " + bfTo,
            before: { fromDate: bfFrom, toDate: bfTo },
            after: { count: corrections.length, corrections: corrections },
          });
        }
        return json_({ ok: true, count: corrections.length, corrections: corrections });
      }

      // One-time data-repair tool for supplier debt payments recorded
      // before this fix shipped — those Ledger entries exist (payments
      // have always created one, since the earlier deferred-payments
      // fix) but may be missing expenseDate (so they don't show up
      // under Reports -> Expenses History for the exact day they were
      // paid), may still carry an old-format category ("Supplier
      // Payment" / "Monthly Procurement Payment"), and may be missing
      // the linkedPaymentId back-reference (needed so Purchase History
      // routes its delete button to deleteSupplierPayment instead of
      // deletePurchase). Re-derives each from the same logic new
      // payments use and persists the correction. Never touches amount,
      // supplier, or anything that would change WHAT was paid — only
      // how it's filed.
      case "resyncSupplierPaymentExpenses": {
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "RESYNC PAYMENTS") return json_({ ok: false, error: "Type RESYNC PAYMENTS exactly to confirm." });
        const resyncAuth = login_(body.username, body.password);
        if (!resyncAuth.ok || resyncAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was changed." });
        const paymentsByLedgerId = {};
        readObjects_("SupplierPayments").forEach(function (p) { if (p.ledgerEntryId) paymentsByLedgerId[p.ledgerEntryId] = p; });
        const resyncCorrections = [];
        readObjects_("Ledger").forEach(function (entry) {
          if (entry.type !== "supplierPayment") return;
          const patch = {};
          const correctDate = expenseDateForShift_(entry.shiftId || null, entry.ts);
          if (entry.expenseDate !== correctDate) patch.expenseDate = correctDate;
          if (entry.category !== SUPPLIER_DEBT_PAYMENT_CATEGORY_) patch.category = SUPPLIER_DEBT_PAYMENT_CATEGORY_;
          const linkedPayment = paymentsByLedgerId[entry.id];
          if (linkedPayment && entry.linkedPaymentId !== linkedPayment.id) patch.linkedPaymentId = linkedPayment.id;
          if (Object.keys(patch).length === 0) return;
          updateObjectById_("Ledger", entry.id, patch);
          resyncCorrections.push({
            id: entry.id, description: entry.description, amount: entry.amount,
            fromExpenseDate: entry.expenseDate || null, toExpenseDate: patch.expenseDate || entry.expenseDate || null,
            fromCategory: entry.category, toCategory: patch.category || entry.category,
          });
        });
        if (resyncCorrections.length) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DATES_BACKFILLED",
            description: "Admin " + body.username + " resynced " + resyncCorrections.length +
              " supplier debt payment entr" + (resyncCorrections.length === 1 ? "y" : "ies") + " (expense date / category / linked payment)",
            after: { count: resyncCorrections.length, corrections: resyncCorrections },
          });
        }
        return json_({ ok: true, count: resyncCorrections.length, corrections: resyncCorrections });
      }

      case "forceEndShift": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        if (!state.activeShiftId) return json_({ ok: true, state: withStockView_(state) });
        const shiftIdBefore = state.activeShiftId;
        const ledger = readObjects_("Ledger");
        const result = bizCloseActiveShift_(state, readSessions_(), ledger, readShifts_(), body.actualCash, true);
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "FORCE_END_SHIFT", shiftId: shiftIdBefore,
          description: "Admin force-closed shift " + shiftIdBefore,
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "closeBusinessDay": {
        requireRole_(body.username, ["admin"]);
        const state0 = getState_();
        const result = bizCloseBusinessDay_(state0, readSessions_(), readShifts_(), readObjects_("Ledger"), body.username);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(state0) });
        setState_(result.state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "BUSINESS_DAY_CLOSED",
          description: "Business day closed — " + result.totalRevenue.toFixed(2) + " EGP" + " revenue, " + result.totalExpenses.toFixed(2) + " EGP" +
            " expenses, " + result.netProfit.toFixed(2) + " EGP" + " net profit across " + result.shiftCount + " shift(s)",
          after: {
            businessDayId: result.businessDayId, totalRevenue: result.totalRevenue, totalCash: result.totalCash,
            totalVisa: result.totalVisa, totalInstapay: result.totalInstapay, totalExpenses: result.totalExpenses,
            netProfit: result.netProfit, shiftCount: result.shiftCount,
          },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "getBusinessDays":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readBusinessDays_() });

      case "resetForProduction": {
        requireRole_(body.username, ["admin"]);
        const result = resetForProduction_(body.username, body.password);
        if (!result.ok) return json_({ ok: false, error: result.error });
        return json_({ ok: true, state: result.state });
      }

      case "resetKeepingInventoryAndLedger": {
        requireRole_(body.username, ["admin"]);
        const keepResult = resetKeepingInventoryAndLedger_(body.username, body.password);
        if (!keepResult.ok) return json_({ ok: false, error: keepResult.error });
        return json_({ ok: true, state: keepResult.state });
      }

      case "freshDayOneReset": {
        requireRole_(body.username, ["admin"]);
        const freshResult = freshDayOneReset_(body.username, body.password, body.confirmText);
        if (!freshResult.ok) return json_({ ok: false, error: freshResult.error });
        return json_({ ok: true, state: freshResult.state, backup: freshResult.backup, summary: freshResult.summary });
      }

      case "resetInventory": {
        requireRole_(body.username, ["admin"]);
        const result = resetInventory_(body.username, body.password);
        if (!result.ok) return json_({ ok: false, error: result.error });
        return json_({ ok: true, state: result.state });
      }

      case "rolloverInventory": {
        requireRole_(body.username, ["admin"]);
        const rolloverResult = bizRolloverInventory_(body.username);
        if (!rolloverResult.ok) return json_({ ok: false, error: rolloverResult.error });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
          description: body.username + " ran the Monthly Rollover (اعتماد كبداية شهر جديد) for " + rolloverResult.month + " — archived a snapshot and set Opening Stock to the current count for all " + rolloverResult.count + " material(s), resetting this period's Purchases/Out counters to zero.",
        });
        return json_({ ok: true, count: rolloverResult.count, month: rolloverResult.month, state: withStockView_(getState_()) });
      }

      case "getInventorySnapshots": {
        requireRole_(body.username, ["admin", "cashier"]);
        const allSnapshots = readObjects_("InventorySnapshots");
        const filteredSnapshots = body.month ? allSnapshots.filter(function (s) { return s.month === body.month; }) : allSnapshots;
        return json_({ items: filteredSnapshots.sort(function (a, b) { return a.materialName.localeCompare(b.materialName); }) });
      }

      case "getInventorySnapshotMonths": {
        requireRole_(body.username, ["admin", "cashier"]);
        const months = Array.from(new Set(readObjects_("InventorySnapshots").map(function (s) { return s.month; }))).sort().reverse();
        return json_({ months: months });
      }

      // ---- Raw materials / suppliers / recurring expenses CRUD (admin) ----
      case "getRawMaterials":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("RawMaterials") });

      // Read-only, added for the offline-migration script — the computed
      // "stock" view (in getState) aggregates batches into one number per
      // material, but migrating to the local server needs the individual
      // batch records themselves (purchase dates, remaining qty per lot)
      // to preserve real FIFO history, not just the current totals.
      case "getBatches":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("Batches") });

      case "submitStaffOrder": {
        requireRole_(body.username, ["admin", "cashier"]);
        const batches = readObjects_("Batches");
        const result = bizSubmitStaffOrder_(getState_(), batches, body.staffId, body.staffName, body.items);
        if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
        setState_(result.state);
        writeBatchesBack_(batches, result.touchedBatchIds);
        result.staffOrder.processedBy = body.username;
        appendObject_("StaffOrders", staffOrderToRow_(result.staffOrder));
        appendObject_("Ledger", {
          id: newId_("ledg"), ts: result.staffOrder.ts, amount: result.staffOrder.totalAmount, direction: "outflow",
          type: "manualAdjustment", category: "Staff Consumption Expense",
          description: result.staffOrder.staffName + " — " + result.staffOrder.items.length + " item(s)",
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
          paidFromDrawer: false, shiftId: result.staffOrder.shiftId, materialId: null, qty: null, unitCost: null,
        });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STAFF_ORDER_LOGGED",
          description: "Staff order for " + result.staffOrder.staffName + " — " + result.staffOrder.totalAmount.toFixed(2) + " EGP",
          shiftId: result.staffOrder.shiftId,
          after: { staffName: result.staffOrder.staffName, totalAmount: result.staffOrder.totalAmount, items: result.staffOrder.items },
        });
        return json_({ ok: true, staffOrder: result.staffOrder, state: withStockView_(result.state) });
      }
      case "getStaffOrders":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readStaffOrders_() });

      // Direct Value Override — the entered number becomes the exact
      // current stock, full stop. Unlike adjustStock (which takes a
      // pre-computed delta from the client), this computes its own delta
      // HERE, against the live remaining at this exact moment, inside the
      // lock. That's the actual fix for the Edit-modal bug: a
      // client-computed delta goes stale the instant any real consumption
      // happens between opening the modal and hitting Save (a sale, a
      // void, anything), silently undershooting the entered target. This
      // action can never go stale — there's no window for it to.
      case "setAbsoluteStock": {
        requireRole_(body.username, ["admin"]);
        const material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
        if (!material) return json_({ ok: false, error: "Material not found" });
        const target = Number(body.targetQty);
        if (isNaN(target) || target < 0) return json_({ ok: false, error: "Enter a valid quantity" });

        const lock = LockService.getScriptLock();
        lock.waitLock(30000);
        let before, after, delta;
        try {
          const batches = readObjects_("Batches");
          before = batches.filter((b) => b.materialId === body.materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
          delta = Math.round((target - before) * 1e6) / 1e6;
          if (delta !== 0) {
            const result = adjustStock_(body.materialId, delta, "correction", body.note || "", body.username);
            after = result.after;
          } else {
            after = before;
          }
        } finally {
          lock.releaseLock();
        }

        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "STOCK_ADJUSTED",
          description: material.name + ": Actual Stock set to " + target + " " + material.unit +
            " (system showed " + before + " " + material.unit + ") — " +
            (delta < 0 ? "DEFICIT of " + Math.abs(delta) : delta > 0 ? "SURPLUS of " + delta : "no variance") + " " + material.unit +
            (body.note ? " — " + body.note : ""),
          before: { remaining: before }, after: { remaining: after, delta: delta },
        });
        return json_({ ok: true, before: before, after: after, delta: delta, state: withStockView_(getState_()) });
      }

      case "adjustStock": {
        requireRole_(body.username, ["admin"]);
        const materials = readObjects_("RawMaterials");
        const material = materials.find((m) => m.id === body.materialId);
        if (!material) return json_({ ok: false, error: "Material not found" });
        const delta = Number(body.deltaQty) || 0;
        if (delta === 0) return json_({ ok: false, error: "Enter a non-zero adjustment" });
        const result = adjustStock_(body.materialId, delta, body.reason, body.note, body.username);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "STOCK_ADJUSTED",
          description: (delta > 0 ? "+" : "") + delta + " " + material.unit + " of " + material.name +
            " (" + body.reason + (body.note ? ": " + body.note : "") + ")",
          before: { remaining: result.before }, after: { remaining: result.after, reason: body.reason, note: body.note || "" },
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "restockMaterial": {
        requireRole_(body.username, ["admin", "cashier"]);
        const result = bizRestockMaterial_(body.materialId, Number(body.qtyAdded), typeof body.unitCost === "number" ? body.unitCost : undefined, body.username);
        if (!result.ok) return json_({ ok: false, error: result.error });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STOCK_RESTOCKED",
          description: "Restocked " + result.materialName + ": +" + result.qtyAdded +
            (result.carryover > 0 ? " (carried over " + result.carryover + " remaining)" : "") +
            " = " + result.newTotal + " total @ " + result.unitCost + " EGP/unit",
          after: { qtyAdded: result.qtyAdded, carryover: result.carryover, newTotal: result.newTotal, unitCost: result.unitCost },
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "realignStock": {
        requireRole_(body.username, ["admin"]);
        const realignResult = bizRealignStock_(body.counts, body.username);
        if (!realignResult.ok) return json_({ ok: false, error: realignResult.error });
        realignResult.results.forEach(function (r) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "INVENTORY_AUDIT_ADJUSTMENT",
            description: r.materialName + ": physical count " + r.actualStock + " " + r.unit + " (system showed " + r.expectedStock + ") — " +
              (r.variance < 0 ? "DEFICIT of " + Math.abs(r.variance) : r.variance > 0 ? "SURPLUS of " + r.variance : "no variance") + " " + r.unit +
              (body.note ? " — " + body.note : "") + " [new baseline]",
            before: { systemRemaining: r.expectedStock },
            after: Object.assign({}, r, { reason: "auditBaseline", note: body.note || null }),
          });
        });
        return json_({ ok: true, adjusted: realignResult.results.length, state: withStockView_(getState_()) });
      }

      case "getStockTrace":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_(bizStockTrace_(body.materialId));

      case "getRestockLog":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readRestockLog_() });

      case "submitWasteInvoice": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state0 = getState_();
        const result = bizSubmitWasteInvoice_(body.materialId, body.wastedQty, body.reason, body.note, body.username, state0.activeShiftId);
        if (!result.ok) return json_({ ok: false, error: result.error });
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STOCK_ADJUSTED",
          shiftId: result.invoice.shiftId,
          description: "Waste Invoice #" + String(result.invoice.invoiceNumber).padStart(3, "0") + ": " + result.invoice.wastedQty + " " + result.invoice.unit + " " + result.invoice.materialName + " — " + result.invoice.reasonLabel + " — " + result.invoice.totalCost.toFixed(2) + " EGP",
          after: { invoiceNumber: result.invoice.invoiceNumber, materialId: result.invoice.materialId, wastedQty: result.invoice.wastedQty, reason: result.invoice.reason, totalCost: result.invoice.totalCost },
        });
        return json_({ ok: true, invoice: result.invoice, state: withStockView_(getState_()) });
      }

      case "getWasteInvoices":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("WasteInvoices").sort(function (a, b) { return b.ts - a.ts; }) });

      case "setActualStock": {
        requireRole_(body.username, ["admin", "cashier"]);
        const materials = readObjects_("RawMaterials");
        const material = materials.find((m) => m.id === body.materialId);
        if (!material) return json_({ ok: false, error: "Material not found" });
        const actual = Number(body.actualStock);
        if (isNaN(actual) || actual < 0) return json_({ ok: false, error: "Enter a valid quantity" });

        const batches = readObjects_("Batches");
        const remaining = batches.filter((b) => b.materialId === body.materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
        // variance is measured against the ROUNDED remaining (what the screen
        // shows); the actual batch adjustment uses the precise difference so
        // the balance lands on the counted number exactly, no float residue.
        const variance = Math.round((Math.round(actual * 100) / 100 - Math.round(remaining * 100) / 100) * 100) / 100;
        const preciseDiff = Math.round((actual - remaining) * 1e6) / 1e6;
        const now = Date.now();
        const reasonLabels = {
          unrecordedWastage: "Unrecorded Wastage", unbilledConsumption: "Unbilled Consumption",
          entryError: "Entry Error", shiftDiscrepancy: "Shift Discrepancy", other: "Other",
        };
        if (Math.abs(variance) > 1e-9 && !reasonLabels[body.reason]) {
          return json_({ ok: false, error: "Select a reason for this variance before saving." });
        }

        // Actually reconciles the system's tracked stock to match the
        // physical count, exactly like the local server — a deficit
        // write-off consumes existing batches, a surplus adds one new
        // batch for the difference.
        let cost = 0;
        const touchedBatchIds = [];
        let newBatch = null;
        if (preciseDiff < -1e-9) {
          const res = consumeFifo_(batches, body.materialId, Math.abs(preciseDiff));
          cost = res.cost;
          touchedBatchIds.push.apply(touchedBatchIds, res.touched);
        } else if (preciseDiff > 1e-9) {
          const res = restoreFifo_(batches, body.materialId, preciseDiff, Number(material.unitCost) || 0, now, "auditAdjustment");
          newBatch = res.newBatch;
        }
        touchedBatchIds.forEach(function (id) {
          const b = batches.find(function (x) { return x.id === id; });
          if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
        });
        if (newBatch) appendObject_("Batches", newBatch);

        updateObjectById_("RawMaterials", body.materialId, {
          actualStock: actual, actualStockUpdatedAt: now, actualStockUpdatedBy: body.username,
        });

        // Deliberately NOT posted to the Ledger as a monetary expense —
        // a stock count variance is an operational/physical discrepancy
        // (عجز الجرد), not cash leaving the business, and posting it as
        // an "expense" was double-counting against Reports' Expenses
        // figures for something that never involved a payment. The FIFO
        // write-off above still happens (system stock has to match the
        // physical count either way) — only the Ledger/expense side is
        // skipped. The full audit trail — item, expected vs actual,
        // variance, unit cost, and the resulting value — lives entirely
        // in this ActivityLogs entry's `after` field, which the Stock
        // Variance & Audit Report (Inventory page) reads directly.
        const stockAuditUnitCost = Number(material.unitCost) || 0;
        const stockAuditVarianceValue = Math.round(Math.abs(variance) * stockAuditUnitCost * 100) / 100;

        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ACTUAL_STOCK_SET",
          description: material.name + ": Actual Stock set to " + actual + " " + material.unit +
            " (system showed " + remaining + " " + material.unit + ") — " +
            (variance < 0 ? "DEFICIT of " + Math.abs(variance) : variance > 0 ? "SURPLUS of " + variance : "no variance") + " " + material.unit +
            (Math.abs(variance) > 1e-9 ? " [" + reasonLabels[body.reason] + "] — " + stockAuditVarianceValue.toFixed(2) + " EGP" : ""),
          before: { systemRemaining: remaining },
          after: {
            materialId: body.materialId, materialName: material.name, unit: material.unit,
            expectedStock: remaining, actualStock: actual, variance: variance,
            unitCost: stockAuditUnitCost, varianceValue: stockAuditVarianceValue,
            reason: body.reason || null,
          },
        });
        return json_({ ok: true, variance: variance, state: withStockView_(getState_()) });
      }

      case "addRawMaterial": {
        requireRole_(body.username, ["admin"]);
        const openingStock = parseFloat(body.openingStock) || 0;
        const item = {
          id: newId_("mat"), name: body.name, unit: body.unit, minStockAlert: parseFloat(body.minStockAlert) || 0, unitCost: parseFloat(body.unitCost) || 0, openingStock: openingStock,
          category: body.category || "", storageLocation: body.storageLocation || "", lastPurchaseCost: parseFloat(body.unitCost) || 0,
        };
        appendObject_("RawMaterials", item);
        // Opening Stock needs to be REAL, trackable inventory — one
        // initial batch backs it, tagged distinctly.
        if (openingStock > 0) {
          appendObject_("Batches", {
            id: newId_("batch"), materialId: item.id, supplierId: null,
            qtyPurchased: openingStock, qtyRemaining: openingStock, unitCost: item.unitCost,
            purchasedAt: Date.now(), source: "openingStock",
          });
        }
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT",
          description: "Added raw material '" + body.name + "'" + (openingStock > 0 ? " with opening stock of " + openingStock + " " + body.unit : ""), after: item,
        });
        return json_({ ok: true, item: item, state: withStockView_(getState_()) });
      }

      case "bulkAddRawMaterials": {
        requireRole_(body.username, ["admin"]);
        const rows = Array.isArray(body.rows) ? body.rows : [];
        const existing = readObjects_("RawMaterials");
        const existingNames = {};
        existing.forEach(function (m) { existingNames[m.name.trim().toLowerCase()] = true; });
        const bulkNow = Date.now();
        let added = 0;
        const skipped = [];

        rows.forEach(function (r) {
          const name = (r.name || "").trim();
          if (!name) return;
          if (existingNames[name.toLowerCase()]) { skipped.push(name); return; }
          const openingStock = parseFloat(r.openingStock) || 0;
          const unitCost = parseFloat(r.unitCost) || 0;
          const item = {
            id: newId_("mat"), name: name, unit: (r.unit || "").trim(), minStockAlert: parseFloat(r.minStockAlert) || 0,
            unitCost: unitCost, openingStock: openingStock, category: (r.category || "").trim(), storageLocation: "", lastPurchaseCost: unitCost,
          };
          appendObject_("RawMaterials", item);
          if (openingStock > 0) {
            appendObject_("Batches", {
              id: newId_("batch"), materialId: item.id, supplierId: null,
              qtyPurchased: openingStock, qtyRemaining: openingStock, unitCost: unitCost,
              purchasedAt: bulkNow, source: "openingStock",
            });
          }
          existingNames[name.toLowerCase()] = true;
          added++;
        });

        if (added > 0) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT",
            description: body.username + " bulk-imported " + added + " raw material(s)" + (skipped.length > 0 ? " (" + skipped.length + " skipped as duplicates)" : ""),
          });
        }
        return json_({ ok: true, added: added, skipped: skipped, state: withStockView_(getState_()) });
      }

      case "updateRawMaterial": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("RawMaterials").find((m) => m.id === body.id);
        const patch = Object.assign({}, body.patch);
        // Normalize numeric fields at write time — strips trailing text
        // like "10kg" down to 10 via parseFloat, rather than storing a
        // bad string (or silently becoming 0 via Number()).
        ["minStockAlert", "unitCost", "lastPurchaseCost"].forEach(function (field) {
          if (patch[field] !== undefined) {
            const n = parseFloat(patch[field]);
            if (!isNaN(n)) patch[field] = n;
          }
        });

        // Opening Stock is now editable, but it's tied to real batches —
        // Purchases/In is DERIVED as (initialStock - openingStock).
        // Changing the number alone without touching actual stock would
        // silently break "System Balance = Opening + Purchases - Out".
        // Apply the delta as a REAL stock change (new batch if
        // increasing, FIFO consumption if decreasing), same mechanism as
        // a manual stock correction, so the physical count and the
        // ledger math move together.
        if (before && patch.openingStock !== undefined && patch.openingStock !== null && patch.openingStock !== "") {
          const newOpening = parseFloat(patch.openingStock);
          if (!isNaN(newOpening) && newOpening !== Number(before.openingStock || 0)) {
          const lock = LockService.getScriptLock();
          lock.waitLock(30000);
          try {
            const delta = Math.round((newOpening - Number(before.openingStock || 0)) * 1e6) / 1e6;
            if (delta !== 0) {
              const batches = readObjects_("Batches");
              if (delta > 0) {
                appendObject_("Batches", {
                  id: newId_("batch"), materialId: body.id, supplierId: null,
                  qtyPurchased: delta, qtyRemaining: delta, unitCost: before.unitCost,
                  purchasedAt: Date.now(), source: "openingStock",
                });
              } else {
                const remaining = batches.filter(function (b) { return b.materialId === body.id; }).reduce(function (a, b) { return a + Number(b.qtyRemaining); }, 0);
                if (Math.abs(delta) > remaining + 1e-9) {
                  return json_({ ok: false, error: "Can't lower Opening Balance by that much — only " + remaining + " " + before.unit + " of actual stock exists to remove." });
                }
                const res = consumeFifo_(batches, body.id, Math.abs(delta));
                writeBatchesBack_(batches, res.touched);
              }
            }
            patch.openingStock = newOpening;
          } finally {
            lock.releaseLock();
          }
          }
        }

        const ok = updateObjectById_("RawMaterials", body.id, patch);
        if (ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT",
            description: "Edited raw material '" + (before ? before.name : body.id) + "'",
            before: before, after: Object.assign({}, before, patch),
          });
        }
        return json_({ ok: ok, state: withStockView_(getState_()) });
      }
      case "deleteRawMaterial": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("RawMaterials").find((m) => m.id === body.id);
        const ok = deleteObjectById_("RawMaterials", body.id);
        if (ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT",
            description: "Deleted raw material '" + (before ? before.name : body.id) + "'", before: before,
          });
        }
        return json_({ ok: ok });
      }

      case "getSuppliers":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("Suppliers") });
      case "addSupplier": {
        requireRole_(body.username, ["admin"]);
        const item = { id: newId_("sup"), name: body.name, contact: body.contact || "", category: body.category || "" };
        appendObject_("Suppliers", item);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "SUPPLIER_CHANGED",
          description: "Added supplier '" + body.name + "'", after: item,
        });
        return json_({ ok: true, item: item });
      }
      case "updateSupplier": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("Suppliers").find((s) => s.id === body.id);
        const ok = updateObjectById_("Suppliers", body.id, body.patch);
        if (ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "SUPPLIER_CHANGED",
            description: "Edited supplier '" + (before ? before.name : body.id) + "'",
            before: before, after: Object.assign({}, before, body.patch),
          });
        }
        return json_({ ok: ok });
      }
      case "deleteSupplier": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("Suppliers").find((s) => s.id === body.id);
        const ok = deleteObjectById_("Suppliers", body.id);
        if (ok) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "SUPPLIER_CHANGED",
            description: "Deleted supplier '" + (before ? before.name : body.id) + "'", before: before,
          });
        }
        return json_({ ok: ok });
      }

      case "getStaffMembers":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("StaffMembers") });

      case "addStaffMember": {
        requireRole_(body.username, ["admin"]);
        const staffName = (body.name || "").trim();
        if (!staffName) return json_({ ok: false, error: "Name is required." });
        const staffItem = { id: newId_("stf"), name: staffName, active: true };
        appendObject_("StaffMembers", staffItem);
        return json_({ ok: true, item: staffItem });
      }

      case "updateStaffMember":
        requireRole_(body.username, ["admin"]);
        return json_({ ok: updateObjectById_("StaffMembers", body.id, body.patch) });

      case "deleteStaffMember":
        requireRole_(body.username, ["admin"]);
        return json_({ ok: deleteObjectById_("StaffMembers", body.id) });

      case "getEventBookings":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("EventBookings").sort(function (a, b) { return a.eventAt - b.eventAt; }) });

      case "addEventBooking": {
        requireRole_(body.username, ["admin", "cashier"]);
        const bookingCustomerName = (body.customerName || "").trim();
        if (!bookingCustomerName) return json_({ ok: false, error: "Customer name is required." });
        if (!body.eventAt) return json_({ ok: false, error: "Event date and time are required." });
        const bookingItem = {
          id: newId_("evt"),
          customerName: bookingCustomerName, phoneNumber: (body.phoneNumber || "").trim(),
          roomId: body.roomId || null, roomName: body.roomName || null,
          eventAt: Number(body.eventAt), eventEndAt: body.eventEndAt ? Number(body.eventEndAt) : null,
          packageType: body.packageType || null, guestCount: body.guestCount ? Number(body.guestCount) : null,
          totalPackagePrice: body.totalPackagePrice ? Number(body.totalPackagePrice) : null,
          depositAmount: Number(body.depositAmount) || 0,
          depositPaymentMethod: body.depositPaymentMethod || "cash",
          description: body.description || "", status: body.status || "confirmed",
          createdAt: Date.now(), createdBy: body.username,
        };
        appendObject_("EventBookings", bookingItem);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_CREATED",
          description: body.username + " booked an event for " + bookingCustomerName + " on " + new Date(bookingItem.eventAt).toLocaleString() +
            (bookingItem.roomName ? " in " + bookingItem.roomName : "") + (bookingItem.depositAmount > 0 ? " — " + bookingItem.depositAmount.toFixed(2) + " EGP deposit" : ""),
          after: bookingItem,
        });
        return json_({ ok: true, item: bookingItem });
      }

      case "updateEventBooking": {
        requireRole_(body.username, ["admin", "cashier"]);
        const bookingBefore = readObjects_("EventBookings").find(function (b) { return b.id === body.id; });
        if (!bookingBefore) return json_({ ok: false, error: "Booking not found." });
        const updateOk = updateObjectById_("EventBookings", body.id, body.patch);
        if (updateOk) {
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_UPDATED",
            description: body.username + " updated the booking for " + bookingBefore.customerName +
              (body.patch && body.patch.status ? " — status set to " + body.patch.status : ""),
            before: bookingBefore, after: Object.assign({}, bookingBefore, body.patch),
          });
        }
        return json_({ ok: updateOk });
      }

      case "deleteEventBooking": {
        requireRole_(body.username, ["admin", "cashier"]);
        const deleteBookingBefore = readObjects_("EventBookings").find(function (b) { return b.id === body.id; });
        const deleteOk = deleteObjectById_("EventBookings", body.id);
        if (deleteOk && deleteBookingBefore) {
          logActivity_({
            actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_DELETED",
            description: body.username + " deleted the booking for " + deleteBookingBefore.customerName + " (" + new Date(deleteBookingBefore.eventAt).toLocaleString() + ")",
            before: deleteBookingBefore,
          });
        }
        return json_({ ok: deleteOk });
      }

      case "getRecurringExpenses":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("RecurringExpenses") });
      case "addRecurringExpense": {
        requireRole_(body.username, ["admin"]);
        const item = { id: newId_("rec"), name: body.name, amount: body.amount || 0, active: body.active !== false };
        appendObject_("RecurringExpenses", item);
        return json_({ ok: true, item: item });
      }
      case "updateRecurringExpense":
        requireRole_(body.username, ["admin"]);
        return json_({ ok: updateObjectById_("RecurringExpenses", body.id, body.patch) });
      case "deleteRecurringExpense":
        requireRole_(body.username, ["admin"]);
        return json_({ ok: deleteObjectById_("RecurringExpenses", body.id) });

      case "addFixedMonthlyCost": {
        requireRole_(body.username, ["admin"]);
        const fixedCostDescription = (body.description || "").trim();
        if (!fixedCostDescription) return json_({ ok: false, error: "Expense description is required." });
        // Optional Inventory Sync: tying this monthly/fixed expense to an
        // actual stock purchase (e.g. a monthly bulk order of coffee
        // beans paid for as a lump-sum fixed cost rather than a normal
        // Daily Expense). Mirrors handleSubmitPurchase_'s own
        // Batches/RawMaterials write exactly, so the stock level (always
        // DERIVED from the sum of Batches.qtyPurchased, never a separate
        // counter -- see getInventoryStatus_) updates immediately and the
        // purchase shows up in Inventory's own stock-movement views, the
        // same as any other purchase would.
        let fixedCostMaterial = null;
        let fixedCostQty = null;
        let fixedCostUnitCost = null;
        let fixedCostAmount;
        if (body.materialId) {
          fixedCostMaterial = readObjects_("RawMaterials").find(function (m) { return m.id === body.materialId; });
          if (!fixedCostMaterial) return json_({ ok: false, error: "Material not found." });
          fixedCostQty = Number(body.qty);
          fixedCostUnitCost = Number(body.unitCost);
          if (!(fixedCostQty > 0)) return json_({ ok: false, error: "Enter a valid quantity for the selected material." });
          if (!(fixedCostUnitCost > 0)) return json_({ ok: false, error: "Enter a valid unit price for the selected material." });
          // The total is always qty * unit price when an item is tied in
          // -- not a separately-entered amount -- so the ledger total and
          // the stock value booked in Batches can never disagree.
          fixedCostAmount = fixedCostQty * fixedCostUnitCost;
        } else {
          if (!body.amount || Number(body.amount) <= 0) return json_({ ok: false, error: "Amount must be greater than zero." });
          fixedCostAmount = Number(body.amount);
        }
        const fixedCostTs = body.ts || Date.now();
        const fixedCostItem = {
          id: newId_("ledg"), ts: fixedCostTs, amount: fixedCostAmount, direction: "outflow",
          // Deliberately still type "fixedMonthlyCost" regardless of the
          // optional inventory link -- this is what keeps it tagged as a
          // Monthly Expense in Reports' Monthly P&L (see the filters at
          // the top of Reports.tsx), exactly like any other fixed cost.
          type: "fixedMonthlyCost", category: body.category || "Fixed Overhead",
          description: fixedCostDescription + (body.notes ? " — " + body.notes : ""),
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
          paidFromDrawer: false, shiftId: null,
          materialId: body.materialId || null, qty: fixedCostQty, unitCost: fixedCostUnitCost,
          paymentSource: "owner_revenue",
        };
        appendObject_("Ledger", fixedCostItem);
        if (fixedCostMaterial) {
          appendObject_("Batches", {
            id: newId_("batch"), materialId: body.materialId, supplierId: null,
            qtyPurchased: fixedCostQty, qtyRemaining: fixedCostQty, unitCost: fixedCostUnitCost,
            purchasedAt: fixedCostTs, source: "monthly_stock_procurement", invoiceId: null, ledgerId: fixedCostItem.id,
          });
          // "Most Recent Purchase Unit Cost" replaces average-cost logic
          // everywhere else in this app -- see handleSubmitPurchase_.
          updateObjectById_("RawMaterials", body.materialId, { unitCost: fixedCostUnitCost, lastPurchaseCost: fixedCostUnitCost });
        }
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_LOGGED",
          description: body.username + " logged a fixed monthly cost: " + fixedCostDescription + " — " + fixedCostAmount.toFixed(2) + " EGP (owner revenue, outside drawer)"
            + (fixedCostMaterial ? " — " + fixedCostQty + " " + fixedCostMaterial.unit + " of " + fixedCostMaterial.name + " added to stock" : ""),
          after: fixedCostItem,
        });
        return json_({ ok: true, item: fixedCostItem });
      }

      case "updateFixedMonthlyCost": {
        requireRole_(body.username, ["admin"]);
        const fixedCostBefore = readObjects_("Ledger").find(function (l) { return l.id === body.id && l.type === "fixedMonthlyCost"; });
        if (!fixedCostBefore) return json_({ ok: false, error: "Entry not found." });
        const fixedCostSafePatch = {};
        if (body.patch && body.patch.description !== undefined) fixedCostSafePatch.description = body.patch.description;
        if (body.patch && body.patch.amount !== undefined) fixedCostSafePatch.amount = Number(body.patch.amount);
        if (body.patch && body.patch.category !== undefined) fixedCostSafePatch.category = body.patch.category;
        if (body.patch && body.patch.ts !== undefined) fixedCostSafePatch.ts = Number(body.patch.ts);
        const fixedCostUpdateOk = updateObjectById_("Ledger", body.id, fixedCostSafePatch);
        if (fixedCostUpdateOk) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_UPDATED",
            description: body.username + " updated a fixed monthly cost entry",
            before: fixedCostBefore, after: Object.assign({}, fixedCostBefore, fixedCostSafePatch),
          });
        }
        return json_({ ok: fixedCostUpdateOk });
      }

      case "deleteFixedMonthlyCost": {
        requireRole_(body.username, ["admin"]);
        const deleteFixedCostBefore = readObjects_("Ledger").find(function (l) { return l.id === body.id && l.type === "fixedMonthlyCost"; });
        if (!deleteFixedCostBefore) return json_({ ok: false, error: "Entry not found." });
        // Same safety rule as deleting a normal purchase (deletePurchase_):
        // if this fixed cost's linked stock batch has already been
        // touched by a sale/waste/etc, deleting it would either leave
        // stock silently inflated (batch kept, ledger gone) or make the
        // batch's own qtyRemaining impossible to account for. Block it
        // with a clear message instead of guessing.
        const deleteFixedCostBatch = findLinkedBatch_(body.id);
        if (deleteFixedCostBatch && !batchIsUntouched_(deleteFixedCostBatch)) {
          const fixedCostUsed = Number(deleteFixedCostBatch.qtyPurchased) - Number(deleteFixedCostBatch.qtyRemaining);
          return json_({ ok: false, error: "Can't delete — " + fixedCostUsed + " of the " + deleteFixedCostBatch.qtyPurchased + " added to stock has already been used in sales or waste. Nothing was changed." });
        }
        const deleteFixedCostOk = deleteObjectById_("Ledger", body.id);
        if (deleteFixedCostOk && deleteFixedCostBatch) deleteObjectById_("Batches", deleteFixedCostBatch.id);
        if (deleteFixedCostOk && deleteFixedCostBefore) {
          logActivity_({
            actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_DELETED",
            description: body.username + " deleted a fixed monthly cost entry: " + deleteFixedCostBefore.description + " — " + Number(deleteFixedCostBefore.amount).toFixed(2) + " EGP",
            before: deleteFixedCostBefore,
          });
        }
        return json_({ ok: deleteFixedCostOk });
      }

      // Admin logs an actual payment of a recurring expense (rent paid this
      // month, etc). Always auto-approved — this isn't a cashier-facing
      // anti-theft surface.
      case "logRecurringExpensePayment": {
        requireRole_(body.username, ["admin"]);
        const entry = {
          id: newId_("ledg"), ts: Date.now(), amount: body.amount, direction: "outflow",
          type: "recurringExpense", category: body.name || "Recurring Expense", description: body.description || "",
          supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: body.receiptUrl || null,
          paidFromDrawer: false, shiftId: null, materialId: null, qty: null, unitCost: null,
        };
        appendObject_("Ledger", entry);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "RECURRING_EXPENSE_PAID",
          description: "Logged payment of " + body.amount + " EGP for '" + body.name + "'",
          after: { name: body.name, amount: body.amount },
        });
        return json_({ ok: true, entry: entry });
      }

      // ---- Ledger / approvals (admin) ----
      case "getLedger":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("Ledger") });

      // Cashier-safe cousin of getLedger above — scoped strictly to the
      // CURRENTLY active shift's own approved drawer expenses, same
      // predicate computeShiftFinancials uses client-side for the "Daily
      // Expenses" KPI, so these rows always sum to that number. Never
      // exposes other (previous/closed) shifts, pending items, or
      // non-drawer entries (monthly payments, supplier invoices) — those
      // stay admin-only via getLedger. Returns an empty list with no
      // active shift, and automatically reflects whichever shift is
      // active by the time this is called, so a cashier's view clears on
      // its own the moment a shift closes and a new one opens.
      case "getShiftExpenses": {
        requireRole_(body.username, ["admin", "cashier"]);
        const state = getState_();
        if (!state.activeShiftId) return json_({ items: [] });
        const items = readObjects_("Ledger").filter(function (l) {
          return l.status === "approved" && l.paidFromDrawer && l.direction === "outflow" && l.shiftId === state.activeShiftId;
        });
        return json_({ items: items });
      }
      case "getPendingApprovals":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("Ledger").filter((l) => l.status === "pending") });

      case "getUnpaidExpenses":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ items: readObjects_("Ledger").filter((l) => l.paymentStatus === "unpaid" && l.status === "approved").sort((a, b) => b.ts - a.ts) });

      case "settleExpense": {
        const settleRole = requireRole_(body.username, ["admin", "cashier"]);
        const validSettleSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
        if (validSettleSources.indexOf(body.paymentSource) === -1) {
          return json_({ ok: false, error: "Select a payment source." });
        }
        const settleEntry = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
        if (!settleEntry) return json_({ ok: false, error: "Entry not found." });
        if (settleEntry.paymentStatus !== "unpaid") return json_({ ok: false, error: "This entry is not marked unpaid." });
        const settlePaidFromDrawer = body.paymentSource === "cash_drawer";
        // Settling with Monthly Payment is always monthly scope, same
        // forcing rule as every creation point -- the original shiftId
        // (set back when it was first logged as a debt) is cleared so it
        // never lands against any shift's drawer reconciliation.
        const settlePatch = body.paymentSource === "monthly_payment"
          ? { paymentStatus: "paid", paymentSource: body.paymentSource, paidFromDrawer: false, expenseScope: "monthly", shiftId: null }
          : { paymentStatus: "paid", paymentSource: body.paymentSource, paidFromDrawer: settlePaidFromDrawer };
        // The cash actually leaves the drawer NOW, at settlement — not
        // whenever this was first logged as a debt (which could be a
        // shift that's already closed). See the local server's
        // identical fix for the full reasoning.
        if (settlePaidFromDrawer) {
          const settleState = getState_();
          if (settleState.activeShiftId) settlePatch.shiftId = settleState.activeShiftId;
        }
        updateObjectById_("Ledger", body.ledgerId, settlePatch);
        logActivity_({
          actorUsername: body.username, actorRole: settleRole, actionType: "EXPENSE_LOGGED", shiftId: settlePatch.shiftId || settleEntry.shiftId,
          description: body.username + " settled a debt: " + settleEntry.description + " — " + settleEntry.amount.toFixed(2) + " EGP now paid via " + body.paymentSource,
          before: { paymentStatus: "unpaid" }, after: settlePatch,
        });
        return json_({ ok: true });
      }

      case "approvePurchase": {
        requireRole_(body.username, ["admin"]);
        const ledger = readObjects_("Ledger");
        const entry = ledger.find((l) => l.id === body.ledgerId);
        if (!entry) return json_({ ok: false, error: "Entry not found" });
        if (entry.status !== "pending") return json_({ ok: false, error: "Entry is not pending" });
        // Only NOW does the purchase actually inject inventory.
        if (entry.materialId && entry.qty) {
          appendObject_("Batches", {
            id: newId_("batch"), materialId: entry.materialId, supplierId: entry.supplierId,
            qtyPurchased: entry.qty, qtyRemaining: entry.qty, unitCost: entry.unitCost,
            purchasedAt: entry.ts, source: entry.type === "stockedBatch" ? "stockedBatch" : "dailyFresh", ledgerId: entry.id,
          });
        }
        updateObjectById_("Ledger", entry.id, { status: "approved" });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_APPROVED", shiftId: entry.shiftId,
          description: "Approved purchase of " + entry.qty + " " + entry.materialId + " (" + entry.amount.toFixed(2) + " EGP" + "), submitted by " + entry.staffUsername,
          before: { status: "pending" }, after: { status: "approved" },
        });
        return json_({ ok: true });
      }
      case "rejectPurchase": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
        updateObjectById_("Ledger", body.ledgerId, { status: "rejected", description: (body.reason ? "[Rejected: " + body.reason + "] " : "[Rejected] ") });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_REJECTED", shiftId: before ? before.shiftId : null,
          description: "Rejected purchase submitted by " + (before ? before.staffUsername : "?") + (body.reason ? " — " + body.reason : ""),
          before: { status: "pending" }, after: { status: "rejected" },
        });
        return json_({ ok: true });
      }

      // ---- Void workflow ----
      case "requestVoid": {
        const role = requireRole_(body.username, ["admin", "cashier"]);
        if (!VOID_REASONS[body.reason]) return json_({ ok: false, error: "Invalid void reason" });
        const state = getState_();
        const room = state.rooms.find((r) => r.id === body.roomId);
        if (!room) return json_({ ok: false, error: "Room not found" });
        const line = room.orders.find((o) => o.menuItemId === body.menuItemId);
        if (!line || line.qty < body.qty || body.qty <= 0) return json_({ ok: false, error: "Invalid quantity to void" });

        // A cashier can get INSTANT execution (skip the pending-approval
        // queue) if an admin authorizes right here with their own
        // credentials — same idea as a manager-key override at a
        // register. Verified independently of the cashier's own session.
        let approvingAdmin = null;
        if (role !== "admin" && body.approvingAdminUsername && body.approvingAdminPassword) {
          const authCheck = login_(body.approvingAdminUsername, body.approvingAdminPassword);
          if (!authCheck.ok || authCheck.role !== "admin") {
            return json_({ ok: false, error: "Admin authorization failed — check the username and password." });
          }
          approvingAdmin = authCheck.username;
        }
        // Offline/Unapproved Void Routing: no admin is available at all
        // (not even remotely, via the on-the-spot flow above) — the
        // cashier can still remove the item and keep checkout moving.
        // Unlike a normal pending request (which deliberately stays ON
        // the bill until reviewed, precisely to prevent a colluding
        // cashier from quietly deleting a paid item), this route removes
        // it and deducts inventory IMMEDIATELY, trading that protection
        // for speed — accountability instead comes from a mandatory,
        // permanent post-hoc admin reconciliation queue.
        const routeUnapproved = role !== "admin" && !approvingAdmin && !!body.routeUnapproved;
        const executesNow = role === "admin" || !!approvingAdmin || routeUnapproved;
        const approverUsername = role === "admin" ? body.username : approvingAdmin;

        const req = {
          id: newId_("void"), ts: Date.now(), roomId: room.id, roomName: room.name,
          menuItemId: body.menuItemId, itemName: line.name, qty: body.qty, unitPrice: line.price,
          billValue: line.price * body.qty, reason: body.reason,
          status: executesNow ? (routeUnapproved ? "unapproved" : "approved") : "pending",
          cashierUsername: body.username, waiterName: body.waiterName || "",
          shiftId: state.activeShiftId,
          approvedBy: executesNow && !routeUnapproved ? approverUsername : null,
          approvedAt: executesNow && !routeUnapproved ? Date.now() : null,
          cogs: null, applied: false, applyError: null,
        };

        if (executesNow) {
          // Cashiers have no authority to void independently — but an
          // admin-initiated (or admin-authorized, or offline-routed)
          // void executes immediately, same auto-approve pattern as
          // procurement.
          const batches = readObjects_("Batches");
          const result = applyVoid_(state, batches, req);
          if (result.ok) {
            req.cogs = result.cogs;
            req.applied = true;
            setState_(result.state);
            writeBatchesBack_(batches, result.touchedBatchIds);
            (result.newBatches || []).forEach(function (nb) { appendObject_("Batches", nb); });
            const reasonCfg = VOID_REASONS[body.reason];
            if (routeUnapproved) {
              // Always posted, even for reasons that wouldn't normally
              // touch inventory (e.g. wrongInput) — an unapproved
              // removal needs a paper trail regardless of COGS, since
              // its whole point is post-hoc reconciliation.
              appendObject_("Ledger", {
                id: newId_("ledg"), ts: req.ts, amount: result.cogs, direction: "outflow", type: "manualAdjustment",
                category: "Unapproved Void — Pending Reconciliation",
                description: req.qty + "x " + req.itemName + " — " + room.name + " (bill value " + req.billValue.toFixed(2) + " EGP" + ")",
                supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
                paidFromDrawer: false, shiftId: state.activeShiftId, materialId: null, qty: null, unitCost: null, paymentSource: null,
              });
            } else if (reasonCfg.deductsInventory && result.cogs > 0) {
              appendObject_("Ledger", {
                id: newId_("ledg"), ts: req.ts, amount: result.cogs, direction: "outflow", type: "manualAdjustment",
                category: reasonCfg.ledgerCategory, description: req.qty + "x " + req.itemName + " — " + room.name,
                supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
                paidFromDrawer: false, shiftId: state.activeShiftId, materialId: null, qty: null, unitCost: null, paymentSource: null,
              });
            }
          } else {
            req.applyError = result.error;
          }
        }
        // Pending (cashier, no admin present, not routed) requests
        // intentionally do NOT touch the room or batches — the item
        // stays fully on the live bill (and therefore in Expected
        // Drawer Cash) until approved.
        appendObject_("VoidRequests", req);
        const wasteClass = (body.reason === "spilled" || body.reason === "customerRejected") ? "Wasted" : "Non-Waste";
        logActivity_({
          actorUsername: body.username, actorRole: role,
          actionType: routeUnapproved ? "UNAPPROVED_VOID_ROUTED" : (approvingAdmin ? "UNDO_ACTION" : "VOID_REQUESTED"),
          location: room.name, shiftId: state.activeShiftId,
          description: req.qty + "x " + req.itemName + " voided (" + VOID_REASONS[body.reason].label + ", " + wasteClass + ") — " +
            req.status + (approvingAdmin ? " — cancelled by " + body.username + ", authorized on the spot by admin " + approvingAdmin : "") +
            (routeUnapproved ? " — NO ADMIN AVAILABLE, routed for post-hoc reconciliation" : ""),
          before: { qty: line.qty },
          after: {
            voided: req.qty, status: req.status, reason: body.reason, wasteClass: wasteClass,
            cashierUsername: body.username, approvingAdmin: approvingAdmin || null, billValue: req.billValue,
          },
        });
        return json_({ ok: true, request: req, state: withStockView_(getState_()) });
      }

      case "getVoidRequests":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("VoidRequests") });

      case "approveVoid": {
        requireRole_(body.username, ["admin"]);
        const requests = readObjects_("VoidRequests");
        const req = requests.find((r) => r.id === body.voidId);
        if (!req) return json_({ ok: false, error: "Void request not found" });
        if (req.status === "approved") return json_({ ok: true, state: withStockView_(getState_()) });

        const state = getState_();
        const batches = readObjects_("Batches");
        const result = applyVoid_(state, batches, req);
        if (!result.ok) {
          updateObjectById_("VoidRequests", req.id, { applyError: result.error });
          return json_({ ok: false, error: result.error });
        }
        setState_(result.state);
        writeBatchesBack_(batches, result.touchedBatchIds);
        (result.newBatches || []).forEach(function (nb) { appendObject_("Batches", nb); });
        updateObjectById_("VoidRequests", req.id, {
          status: "approved", approvedBy: body.username, approvedAt: Date.now(),
          cogs: result.cogs, applied: true, applyError: null,
        });
        const reasonCfg = VOID_REASONS[req.reason];
        if (reasonCfg && reasonCfg.deductsInventory && result.cogs > 0) {
          appendObject_("Ledger", {
            id: newId_("ledg"), ts: Date.now(), amount: result.cogs, direction: "outflow", type: "manualAdjustment",
            category: reasonCfg.ledgerCategory, description: req.qty + "x " + req.itemName + " — " + req.roomName,
            supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
            paidFromDrawer: false, shiftId: req.shiftId, materialId: null, qty: null, unitCost: null,
          });
        }
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "VOID_APPROVED",
          location: req.roomName, shiftId: req.shiftId,
          description: "Approved void of " + req.qty + "x " + req.itemName + " (originally requested by " + req.cashierUsername + ")",
          before: { status: "pending" }, after: { status: "approved", cogs: result.cogs },
        });
        return json_({ ok: true, state: withStockView_(result.state) });
      }

      case "denyVoid": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("VoidRequests").find((r) => r.id === body.voidId);
        updateObjectById_("VoidRequests", body.voidId, { status: "denied", approvedBy: body.username, approvedAt: Date.now() });
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "VOID_DENIED",
          location: before ? before.roomName : "", shiftId: before ? before.shiftId : null,
          description: "Denied void request" + (before ? " for " + before.qty + "x " + before.itemName + " (requested by " + before.cashierUsername + ")" : ""),
          before: { status: "pending" }, after: { status: "denied" },
        });
        return json_({ ok: true });
      }

      // Offline/Unapproved Void Routing — the item was already removed
      // from the bill and inventory already deducted at request time (see
      // requestVoid's routeUnapproved path); this is purely a post-hoc
      // administrative sign-off, not a business-logic action. "Approve"
      // confirms it was legitimate. "Flag as Discrepancy" leaves a
      // permanent red flag on the record for follow-up — nothing is
      // reversed automatically since the item is already gone and the
      // stock already moved; this is about accountability, not undo.
      case "reconcileUnapprovedVoid": {
        requireRole_(body.username, ["admin"]);
        const before = readObjects_("VoidRequests").find((r) => r.id === body.voidId);
        if (!before) return json_({ ok: false, error: "Void request not found" });
        if (before.status !== "unapproved") return json_({ ok: false, error: "This request has already been reconciled" });
        const newStatus = body.decision === "flag_discrepancy" ? "discrepancy" : "approved";
        updateObjectById_("VoidRequests", body.voidId, { status: newStatus, approvedBy: body.username, approvedAt: Date.now() });
        logActivity_({
          actorUsername: body.username, actorRole: "admin",
          actionType: body.decision === "flag_discrepancy" ? "UNAPPROVED_VOID_FLAGGED" : "UNAPPROVED_VOID_RECONCILED",
          location: before.roomName, shiftId: before.shiftId,
          description: (body.decision === "flag_discrepancy" ? "Flagged as DISCREPANCY: " : "Reconciled: ") +
            before.qty + "x " + before.itemName + " (originally routed by " + before.cashierUsername + ", " + before.billValue.toFixed(2) + " EGP" + " bill value)" +
            (body.note ? " — Note: " + body.note : ""),
          before: { status: "unapproved" }, after: { status: newStatus, note: body.note || null },
        });
        return json_({ ok: true });
      }

      case "setFraudThreshold": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        const before = state.fraudThresholdPercent;
        state.fraudThresholdPercent = Number(body.percent) || 0;
        setState_(state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "FRAUD_THRESHOLD_CHANGED",
          description: "Fraud threshold changed from " + before + "% to " + state.fraudThresholdPercent + "%",
          before: { percent: before }, after: { percent: state.fraudThresholdPercent },
        });
        return json_({ state: withStockView_(state) });
      }

      case "setGeofenceConfig": {
        requireRole_(body.username, ["admin"]);
        const state = getState_();
        const before = { enabled: state.geofenceEnabled, lat: state.cafeLat, lng: state.cafeLng, radiusMeters: state.geofenceRadiusMeters };
        state.geofenceEnabled = !!body.enabled;
        state.cafeLat = Number(body.lat) || 0;
        state.cafeLng = Number(body.lng) || 0;
        state.geofenceRadiusMeters = Number(body.radiusMeters) || 50;
        setState_(state);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "GEOFENCE_CONFIG_CHANGED",
          description: "Geofence config updated — enabled=" + state.geofenceEnabled + ", radius=" + state.geofenceRadiusMeters + "m",
          before: before, after: { enabled: state.geofenceEnabled, lat: state.cafeLat, lng: state.cafeLng, radiusMeters: state.geofenceRadiusMeters },
        });
        return json_({ state: withStockView_(state) });
      }

      case "getActivityLogs":
        requireRole_(body.username, ["admin"]);
        return json_({ items: readObjects_("ActivityLogs") });

      case "resetMenuAndRecipes": {
        requireRole_(body.username, ["admin"]);
        const auth = login_(body.username, body.password);
        if (!auth.ok || auth.role !== "admin") {
          return json_({ ok: false, error: "Password incorrect — reset cancelled. Nothing was changed." });
        }
        const result = resetMenuAndRecipes_(body.username);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
          description: body.username + " rebuilt the entire menu from source — " + result.materialsCreated + " new material(s) created, " + result.itemsCreated + " menu item(s) rebuilt with recipes.",
        });
        return json_({
          ok: true, materialsCreated: result.materialsCreated, itemsCreated: result.itemsCreated,
          unresolved: result.unresolved, state: result.state,
        });
      }

      case "importAllData": {
        // Normal case: the caller already exists on the cloud (e.g. a
        // second migration, or after an earlier sync already added
        // them) — validate exactly as before.
        //
        // Bootstrap case: this is the FIRST-EVER migration, so the
        // caller's own admin account genuinely doesn't exist on the
        // cloud yet — requireRole_/login_ against the cloud's Accounts
        // sheet can never succeed here no matter how correct the
        // caller's credentials are, which is exactly what threw
        // "Unknown user" and halted the whole migration before a
        // single account could even be upserted. Instead, verify the
        // caller's claimed identity against THEIR OWN account record
        // in the payload being imported: same password-hash and role
        // checks login_ does, just checked against the payload instead
        // of the cloud's not-yet-populated sheet. This preserves the
        // exact same security guarantee (a valid admin password and
        // the confirm phrase are still both required) without
        // depending on the cloud already knowing about the account —
        // it does NOT skip authentication, it only changes what it's
        // authenticated against.
        const cloudHasCaller = accountsRows_().rows.some(function (r) { return r[0] === body.username; });
        let callerRole = null;
        if (cloudHasCaller) {
          callerRole = requireRole_(body.username, ["admin"]);
          const importAuth = login_(body.username, body.password);
          if (!importAuth.ok || importAuth.role !== "admin") {
            return json_({ ok: false, error: "Password incorrect — nothing was changed." });
          }
        } else {
          const claimedAccount = (Array.isArray(body.accounts) ? body.accounts : []).find(function (a) { return a.username === body.username; });
          if (!claimedAccount || claimedAccount.role !== "admin" || sha256Hex_(String(body.password || "")) !== claimedAccount.passwordHash) {
            return json_({ ok: false, error: "Password incorrect — nothing was changed." });
          }
          callerRole = "admin";
        }
        if (body.confirmPhrase !== "MIGRATE FROM CAFE") {
          return json_({ ok: false, error: "Confirmation phrase didn't match — nothing was changed." });
        }
        // Upsert every account BEFORE the actual table/state import —
        // this is what lets the bootstrap case above (and every
        // ordinary username reference inside the imported data) exist
        // on the cloud from this point forward, so nothing downstream
        // ever hits "Unknown user" again for this migration.
        const accountsAdded = upsertAccountsFromPayload_(body);
        const importResult = importAllData_(body);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
          description: body.username + " migrated all data from the café's local database — " + Object.keys(importResult.tableSummary).map(function (k) { return k + ":" + importResult.tableSummary[k]; }).join(", ") + (accountsAdded > 0 ? "; " + accountsAdded + " new account(s) added" : ""),
        });
        return json_({ ok: true, tableSummary: importResult.tableSummary, accountsAdded: accountsAdded, state: withStockView_(getState_()) });
      }

      // Routine, unattended sync from the café's local server — runs
      // automatically every ~30s in the background, so it's
      // authenticated the same way every ordinary action is (the
      // shared secret checked once at the very top of doPost), NOT a
      // human-entered password + confirm phrase like the one-time
      // Migrate to Cloud tool above. The café is treated as
      // authoritative: each sync fully replaces cloud business data
      // with the latest local snapshot, same replace semantics as a
      // manual migration, just repeated automatically and silently.
      case "autoSyncFromLocal": {
        const autoSyncAccountsAdded = upsertAccountsFromPayload_(body);
        const syncResult = importAllData_(body);
        return json_({ ok: true, tableSummary: syncResult.tableSummary, accountsAdded: autoSyncAccountsAdded });
      }

      case "submitPurchaseInvoice": {
        requireRole_(body.username, ["admin", "cashier"]);
        const invResult = submitPurchaseInvoice_(body);
        if (!invResult.ok) return json_(invResult);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED", shiftId: body.shiftId || null,
          description: body.username + " logged a supplier invoice: " + invResult.itemCount + " item(s) for " + invResult.totalAmount.toFixed(2) + " EGP (" + invResult.paymentType + ")",
        });
        return json_({ ok: true, invoiceId: invResult.invoiceId, totalAmount: invResult.totalAmount, itemCount: invResult.itemCount, state: withStockView_(getState_()) });
      }

      case "recordStaffAdvance": {
        requireRole_(body.username, ["admin"]);
        const advResult = recordStaffAdvance_(body);
        if (!advResult.ok) return json_(advResult);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_LOGGED", shiftId: advResult.shiftId,
          description: body.username + " logged an advance of " + Number(body.amount).toFixed(2) + " EGP to " + body.recipientName
            + (advResult.fromDrawer
              ? " (paid from the cash drawer — reduces this shift's expected cash; deducted from Monthly P&L at month-end)"
              : " (السلف والخصومات الشهرية — Monthly Revenue, deducted only from Monthly P&L at month-end)"),
        });
        return json_({ ok: true, ledgerId: advResult.entry.id });
      }

      case "recordSupplierPayment": {
        requireRole_(body.username, ["admin", "cashier"]);
        const payResult = recordSupplierPayment_(body);
        if (!payResult.ok) return json_(payResult);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
          shiftId: payResult.shiftId || null,
          description: body.username + " recorded a payment of " + Number(body.amount).toFixed(2) + " EGP to a supplier via " + body.paymentSource
            + " (" + (body.expenseScope === "monthly" ? "Monthly Consolidated Expense" : "Daily Shift Expense") + ")",
        });
        return json_({ ok: true, paymentId: payResult.paymentId });
      }

      case "deleteSupplierPayment": {
        // Admin-only per explicit request.
        requireRole_(body.username, ["admin"]);
        const paymentBefore = readObjects_("SupplierPayments").find(function (p) { return p.id === body.paymentId; });
        const delPayResult = deleteSupplierPayment_(body.paymentId);
        if (!delPayResult.ok) return json_(delPayResult);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DELETED",
          description: body.username + " deleted a supplier payment" +
            (paymentBefore ? " — " + paymentBefore.amount.toFixed(2) + " EGP" : ""),
          before: paymentBefore || null,
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "clearExpensesLedger": {
        // Admin-only, permanently deletes real financial history —
        // same typed-confirmation-phrase + password re-auth safety
        // level as Force Delete Invoice, since there's no undo.
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "CLEAR LEDGER") return json_({ ok: false, error: "Type CLEAR LEDGER exactly to confirm." });
        const clearAuth = login_(body.username, body.password);
        if (!clearAuth.ok || clearAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was cleared." });
        const clearResult = clearExpensesLedger_();
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSES_LEDGER_CLEARED",
          description: body.username + " cleared the entire Expenses Ledger — " + clearResult.count + " settlement(s) totaling " + clearResult.totalCleared.toFixed(2) + " EGP permanently deleted.",
          // NOT the full clearedRecords array — see the identical fix
          // and reasoning in server/index.js.
          before: { clearedRecordsSample: clearResult.clearedRecords.slice(0, 20), count: clearResult.count, totalCleared: clearResult.totalCleared },
          after: { count: 0 },
        });
        return json_({ ok: true, count: clearResult.count, totalCleared: clearResult.totalCleared, state: withStockView_(getState_()) });
      }

      case "getSupplierBalances":
        requireRole_(body.username, ["admin", "cashier"]);
        return json_({ balances: getSupplierBalances_() });

      case "getSupplierLedger":
        requireRole_(body.username, ["admin", "cashier"]);
        if (!body.supplierId) return json_({ ok: false, error: "Supplier is required." });
        return json_({ ok: true, ledger: getSupplierLedger_(body.supplierId) });

      case "deletePurchase": {
        // Admin-only per explicit request — deleting a logged expense/
        // purchase is a real financial correction, not a routine
        // cashier action.
        requireRole_(body.username, ["admin"]);
        const entryBefore = readObjects_("Ledger").find(function (l) { return l.id === body.ledgerId; });
        const delResult = deletePurchase_(body.ledgerId);
        if (!delResult.ok) return json_(delResult);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_DELETED",
          description: body.username + " deleted a logged expense — " +
            (entryBefore ? Number(entryBefore.amount).toFixed(2) + " EGP, \"" + (entryBefore.description || entryBefore.category) + "\"" : body.ledgerId),
          before: entryBefore ? { amount: entryBefore.amount, description: entryBefore.description, category: entryBefore.category } : null,
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "updatePurchase": {
        requireRole_(body.username, ["admin", "cashier"]);
        const updResult = updatePurchase_(body);
        if (!updResult.ok) return json_(updResult);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
          description: body.username + " edited a procurement entry",
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "deleteSupplierInvoice": {
        // Admin-only per explicit request — deleting a supplier invoice
        // is a real financial correction, not a routine cashier action.
        requireRole_(body.username, ["admin"]);
        const delInvResult = deleteSupplierInvoice_(body.invoiceId);
        if (!delInvResult.ok) return json_(delInvResult);
        logActivity_({
          actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
          description: body.username + " deleted a supplier invoice",
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "forceDeleteSupplierInvoice": {
        requireRole_(body.username, ["admin"]);
        if (body.confirmText !== "FORCE DELETE") return json_({ ok: false, error: "Type FORCE DELETE exactly to confirm." });
        const forceAuth = login_(body.username, body.password);
        if (!forceAuth.ok || forceAuth.role !== "admin") return json_({ ok: false, error: "Password incorrect — nothing was deleted." });
        const invoiceBefore = readObjects_("PurchaseInvoices").find(function (i) { return i.id === body.invoiceId; });
        const forceDelResult = forceDeleteSupplierInvoice_(body.invoiceId);
        if (!forceDelResult.ok) return json_(forceDelResult);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "SUPPLIER_INVOICE_FORCE_DELETED",
          description: body.username + " force-deleted a supplier invoice" +
            (invoiceBefore ? " — " + invoiceBefore.totalAmount.toFixed(2) + " EGP from " + invoiceBefore.supplierName + " (bypassed the already-used stock check)" : ""),
          before: invoiceBefore || null,
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "updateSupplierInvoice": {
        requireRole_(body.username, ["admin"]);
        const updInvResult = updateSupplierInvoice_(body);
        if (!updInvResult.ok) return json_(updInvResult);
        logActivity_({
          actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_LOGGED",
          description: body.username + " edited a supplier invoice",
        });
        return json_({ ok: true, state: withStockView_(getState_()) });
      }

      case "repairMenuRecipes": {
        requireRole_(body.username, ["admin"]);
        const repairResult = repairMenuRecipes_(body.username);
        return json_({
          ok: true, materialsCreated: repairResult.materialsCreated, itemsFixed: repairResult.itemsFixed,
          stillUnresolved: repairResult.stillUnresolved, state: repairResult.state,
        });
      }

      default:
        return json_({ error: "Unknown action" });
    }
  } catch (err) {
    return json_({ error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------- Full Menu Catalog Import (one-time, additive, admin) ----------
// Materials: [name, unit, minStockAlert]. Units are inferred from the scale
// of the recipe amounts given (kg for solids/powders, L for liquids/syrups,
// pcs for whole countable items, "bunch"/"scoop" for the two special cases).
function menuResetMaterials_() {
  return [
    ["زبادي", "kg", 1, 10],
    ["عسل", "kg", 1, 200],
    ["لبن", "L", 1, 43],
    ["سكر", "kg", 1, 30],
    ["تلج", "kg", 1, 0],
    ["توبينج فراوله", "kg", 1, 160],
    ["توبينج مانجو", "kg", 1, 160],
    ["توبينج بيري", "kg", 1, 160],
    ["توبينج راس بيري", "kg", 1, 160],
    ["توبينج باشون فروت", "kg", 1, 160],
    ["بودر فانيليا", "kg", 1, 180],
    ["صوص شوكليت", "kg", 1, 165],
    ["صوص كراميل", "kg", 1, 165],
    ["بودر شوكليت", "kg", 1, 260],
    ["اسبريسو", "kg", 1, 700],
    ["نعناع سيرب", "L", 1, 90],
    ["بن تركي", "kg", 1, 420],
    ["مانجو فريش", "kg", 1, 60],
    ["فراوله فريش", "kg", 1, 55],
    ["شاي باكت", "pcs", 1, 1.5],
    ["مكسرات", "kg", 1, 600],
    ["سما نوتيلا", "kg", 1, 160],
    ["سما وايت", "kg", 1, 170],
    ["سما فسدق", "kg", 1, 550],
    ["سما لوتس", "kg", 1, 160],
    ["حليب مكثف", "L", 1, 285],
    ["اوريو", "kg", 1, 15],
    ["جوافه فروزين", "kg", 1, 75],
    ["فراوله فروزين", "kg", 1, 80],
    ["كيوي فروزين", "kg", 1, 180],
    ["بلح فروزين", "kg", 1, 75],
    ["افوكادو فروزين", "kg", 1, 250],
    ["بطيخ فروزين", "kg", 1, 75],
    ["رمان فروزين", "kg", 1, 75],
    ["سيرب فانيليا", "L", 1, 180],
    ["سيرب بندق", "L", 1, 180],
    ["سيرب بلوكراساو", "L", 1, 180],
    ["ايس كريم", "kg", 1, 80],
    ["ريدبول", "pcs", 1, 53],
    ["كان", "pcs", 1, 12.5],
    ["مياه ص", "pcs", 1, 5],
    ["مياه ك", "pcs", 1, 8.5],
    ["مشروب شعير", "L", 1, 13],
    ["مولتن كيك", "kg", 1, 35],
    ["تشيز كيك", "kg", 1, 40],
    ["براونيز", "kg", 1, 30],
    ["سيرب موهيتو", "L", 1, 170],
    ["مانجو فروزين", "kg", 1, 125],
    ["خوخ فروزين", "kg", 1, 150],
    ["فواكهه قطع", "pcs", 1, 15],
    ["موز", "kg", 1, 35],
    ["ليمون", "kg", 1, 25],
    ["جهينه تفاح", "kg", 1, 30],
    ["جهينه اناناس", "kg", 1, 35],
    ["نعناع فريش", "kg", 1, 1],
    ["سيرب سويت اند ساور", "L", 1, 180],
    ["ليمون قطع", "pcs", 1, 0.5],
    ["سيرب شيري", "L", 1, 170],
    ["اكسترا توبينج", "kg", 1, 170],
    ["عجينه وافل", "kg", 1, 10],
    ["معسل فاخر", "kg", 1, 740],
    ["معسل دندش", "kg", 1, 550],
    ["معسل مزايا", "kg", 1, 710],
    ["نسكافيه", "kg", 1, 1200],
    ["شاي سايب", "kg", 1, 200],
    ["قرنفل", "kg", 1, 900],
    ["شاي اخضر", "kg", 1, 2],
    ["شاي نكهات", "kg", 1, 5],
    ["قرفه عيدان", "kg", 1, 300],
    ["اعشاب باكت", "pcs", 1, 2],
    ["سحلب بودر", "kg", 1, 130],
    ["توبينج جوز الهند", "kg", 1, 160],
    ["صوص كيندر", "kg", 1, 165],
    ["فيروز", "pcs", 1, 45],
    ["كومبوت اناناس", "kg", 1, 160]
  ];
}

function menuResetItems_() {
  return {
    "Espresso": { price: 35, category: "Coffee", ingredients: [["اسبريسو", 0.007]] },
    "Espresso Double": { price: 45, category: "Coffee", ingredients: [["اسبريسو", 0.014]] },
    "Macchiato": { price: 35, category: "Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.02]] },
    "Macchiato Double": { price: 50, category: "Coffee", ingredients: [["اسبريسو", 0.014], ["لبن", 0.04]] },
    "Cappuccino": { price: 60, category: "Coffee", ingredients: [["اسبريسو", 0.014], ["لبن", 0.15], ["سكر", 0.01]] },
    "Latte": { price: 60, category: "Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["سكر", 0.01]] },
    "Spanish Latte": { price: 65, category: "Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["حليب مكثف", 0.03]] },
    "Mocha": { price: 60, category: "Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["صوص شوكليت", 0.03]] },
    "Cortado": { price: 50, category: "Coffee", ingredients: [["لبن", 0.1], ["اسبريسو", 0.014], ["سكر", 0.01]] },
    "Nescafe": { price: 60, category: "Coffee", ingredients: [["نسكافيه", 0.005], ["لبن", 0.15]] },
    "Hazelnut Coffee": { price: 60, category: "Coffee", ingredients: [["بن تركي", 0.01], ["سيرب بندق", 0.03], ["لبن", 0.1]] },
    "Nutella Coffee": { price: 65, category: "Coffee", ingredients: [["بن تركي", 0.01], ["لبن", 0.1], ["سما نوتيلا", 0.05]] },
    "French Coffee": { price: 45, category: "Coffee", ingredients: [["بن تركي", 0.01], ["لبن", 0.1], ["سكر", 0.01]] },
    "Turkish Coffee": { price: 30, category: "Coffee", ingredients: [["بن تركي", 0.015], ["سكر", 0.01]] },
    "Turkish Coffee Double": { price: 35, category: "Coffee", ingredients: [["بن تركي", 0.025], ["سكر", 0.01]] },
    "Classic Frappe": { price: 70, category: "Coffee Frappe", ingredients: [["بودر فانيليا", 0.03], ["اسبريسو", 0.007], ["تلج", 1.0], ["لبن", 0.15], ["ايس كريم", 0.07]] },
    "Nutella Frappe": { price: 75, category: "Coffee Frappe", ingredients: [["بودر فانيليا", 0.03], ["سما نوتيلا", 0.04], ["تلج", 1.0], ["لبن", 0.15], ["ايس كريم", 0.07]] },
    "Lotus Frappe": { price: 75, category: "Coffee Frappe", ingredients: [["بودر فانيليا", 0.03], ["سما لوتس", 0.04], ["تلج", 1.0], ["لبن", 0.15], ["ايس كريم", 0.07]] },
    "Caramel Frappe": { price: 80, category: "Coffee Frappe", ingredients: [["بودر فانيليا", 0.03], ["اسبريسو", 0.007], ["تلج", 1.0], ["لبن", 0.15], ["ايس كريم", 0.07], ["صوص كراميل", 0.03]] },
    "Hazelnut Frappe": { price: 90, category: "Coffee Frappe", ingredients: [["بودر فانيليا", 0.03], ["سما فسدق", 0.03], ["تلج", 1.0], ["لبن", 0.15], ["ايس كريم", 0.07]] },
    "Iced Latte": { price: 70, category: "Ice Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["سكر", 0.02]] },
    "Iced Spanish Latte": { price: 75, category: "Ice Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["سكر", 0.02], ["حليب مكثف", 0.02]] },
    "Iced Mocha": { price: 75, category: "Ice Coffee", ingredients: [["اسبريسو", 0.007], ["لبن", 0.15], ["سكر", 0.02], ["صوص شوكليت", 0.02]] },
    "Iced Cappuccino": { price: 70, category: "Ice Coffee", ingredients: [["نسكافيه", 0.005], ["لبن", 0.15], ["سكر", 0.02]] },
    "Vanilla Shake": { price: 60, category: "Milkshake", ingredients: [["ايس كريم", 0.21], ["لبن", 0.1]] },
    "Chocolate Shake": { price: 65, category: "Milkshake", ingredients: [["صوص شوكليت", 0.03], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Mango Shake": { price: 70, category: "Milkshake", ingredients: [["مانجو فروزين", 0.1], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Strawberry Shake": { price: 65, category: "Milkshake", ingredients: [["توبينج فراوله", 0.025], ["ايس كريم", 0.21], ["لبن", 0.1]] },
    "Mix Berry Shake": { price: 65, category: "Milkshake", ingredients: [["توبينج بيري", 0.015], ["توبينج راس بيري", 0.015], ["ايس كريم", 0.21], ["لبن", 0.1]] },
    "Passion Fruit Shake": { price: 65, category: "Milkshake", ingredients: [["توبينج باشون فروت", 0.025], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Oreo Shake": { price: 70, category: "Milkshake", ingredients: [["اوريو", 1.0], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Nutella Shake": { price: 75, category: "Milkshake", ingredients: [["سما نوتيلا", 0.03], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Lotus Shake": { price: 75, category: "Milkshake", ingredients: [["لبن", 0.03], ["ايس كريم", 0.21]] },
    "Pistachio Shake": { price: 80, category: "Milkshake", ingredients: [["سما فسدق", 0.03], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Caramel Shake": { price: 75, category: "Milkshake", ingredients: [["صوص كراميل", 0.03], ["لبن", 0.1], ["ايس كريم", 0.21]] },
    "Kinder Shake": { price: 75, category: "Milkshake", ingredients: [["لبن", 0.2], ["صوص كيندر", 0.03], ["تلج", 0.1]] },
    "Mango": { price: 65, category: "Fresh Juice", ingredients: [["مانجو فريش", 0.25]] },
    "Strawberry": { price: 60, category: "Fresh Juice", ingredients: [["فراوله فروزين", 0.2], ["سكر", 0.03], ["لبن", 0.15]] },
    "Guava": { price: 60, category: "Fresh Juice", ingredients: [["جوافه فروزين", 0.2], ["لبن", 0.15], ["سكر", 0.03]] },
    "Banana": { price: 60, category: "Fresh Juice", ingredients: [["موز", 0.15], ["لبن", 0.15], ["سكر", 0.03]] },
    "Kiwi": { price: 70, category: "Fresh Juice", ingredients: [["كيوي فروزين", 0.2], ["سكر", 0.03]] },
    "Watermelon": { price: 65, category: "Fresh Juice", ingredients: [["بطيخ فروزين", 0.25], ["سكر", 0.02]] },
    "Pomegranate": { price: 60, category: "Fresh Juice", ingredients: [["رمان فروزين", 0.25], ["سكر", 0.02]] },
    "Lemon": { price: 45, category: "Fresh Juice", ingredients: [["ليمون", 0.06], ["سكر", 0.04], ["تلج", 1.0], ["لبن", 0.02]] },
    "Lemon Mint": { price: 55, category: "Fresh Juice", ingredients: [["ليمون", 0.06], ["نعناع سيرب", 0.04], ["سكر", 0.1], ["تلج", 1.0], ["لبن", 0.025]] },
    "Date": { price: 70, category: "Fresh Juice", ingredients: [["بلح فروزين", 0.2], ["سكر", 0.01], ["لبن", 0.15]] },
    "Avocado": { price: 80, category: "Fresh Juice", ingredients: [["افوكادو فروزين", 0.12], ["لبن", 0.15], ["ايس كريم", 0.07]] },
    "Classic Yogurt": { price: 60, category: "Fresh Juice", ingredients: [["زبادي", 2.0], ["سكر", 0.02], ["لبن", 0.1]] },
    "Watermelon Mint": { price: 70, category: "Frozen Fresh", ingredients: [["بطيخ فروزين", 0.25], ["نعناع فريش", 1.0], ["تلج", 1.0], ["سكر", 0.02]] },
    "Passion Fruit Smoothie": { price: 65, category: "Frozen Fresh", ingredients: [["توبينج باشون فروت", 0.04], ["تلج", 1.0], ["سكر", 0.02]] },
    "Mango Smoothie": { price: 70, category: "Frozen Fresh", ingredients: [["مانجو فروزين", 0.1], ["سكر", 0.03], ["توبينج مانجو", 0.02]] },
    "Strawberry Smoothie": { price: 70, category: "Frozen Fresh", ingredients: [["فراوله فروزين", 0.2], ["سكر", 0.02], ["توبينج فراوله", 0.02]] },
    "Lemon Mint Smoothie": { price: 60, category: "Frozen Fresh", ingredients: [["ليمون", 0.075], ["سكر", 0.04], ["تلج", 1.0], ["لبن", 0.02]] },
    "Mix Berry Smoothie": { price: 65, category: "Frozen Fresh", ingredients: [["توبينج بيري", 0.02], ["توبينج راس بيري", 0.02], ["جهينه اناناس", 0.15], ["سيرب بلوكراساو", 0.02]] },
    "Peach Smoothie": { price: 65, category: "Frozen Fresh", ingredients: [["خوخ فروزين", 0.15], ["تلج", 0.1]] },
    "Pina Colada": { price: 75, category: "Frozen Fresh", ingredients: [["توبينج جوز الهند", 0.02], ["كومبوت اناناس", 0.03], ["تلج", 0.1]] },
    "Classic Cocktail": { price: 70, category: "Cocktails", ingredients: [["مانجو فروزين", 0.1], ["فراوله فروزين", 0.1], ["جوافه فروزين", 0.1], ["تلج", 1.0], ["سكر", 0.02]] },
    "Mix Power": { price: 80, category: "Cocktails", ingredients: [["افوكادو فروزين", 0.06], ["بلح فروزين", 0.1], ["مكسرات", 0.015], ["عسل", 0.03], ["لبن", 0.15], ["سكر", 0.02]] },
    "Mango Dream": { price: 75, category: "Cocktails", ingredients: [["مانجو فروزين", 0.1], ["خوخ فروزين", 0.1], ["ايس كريم", 0.07], ["توبينج باشون فروت", 0.025]] },
    "Berry Bomb": { price: 75, category: "Cocktails", ingredients: [["فراوله فروزين", 0.1], ["توبينج بيري", 0.02], ["توبينج راس بيري", 0.02], ["سكر", 0.02]] },
    "Zabadooo": { price: 75, category: "Cocktails", ingredients: [["زبادي", 1.0], ["مانجو فروزين", 0.1], ["فواكهه قطع", 1.0], ["سكر", 0.02], ["تلج", 1.0]] },
    "Twist": { price: 80, category: "Cocktails", ingredients: [["مانجو فروزين", 0.1], ["كيوي فروزين", 0.1], ["ايس كريم", 0.07], ["سكر", 0.02]] },
    "Glitch Cocktail": { price: 85, category: "Cocktails", ingredients: [["زبادي", 1.0], ["مانجو فروزين", 0.1], ["ايس كريم", 0.14], ["موز", 0.1], ["عسل", 0.02], ["لبن", 0.1]] },
    "Hot Chocolate": { price: 60, category: "Hot Drinks", ingredients: [["لبن", 0.1], ["بودر شوكليت", 0.03]] },
    "Hot Chocolate Nutella": { price: 70, category: "Hot Drinks", ingredients: [["لبن", 0.1], ["بودر شوكليت", 0.03], ["سما نوتيلا", 0.02]] },
    "Hot Cider": { price: 50, category: "Hot Drinks", ingredients: [["جهينه تفاح", 0.15], ["قرفه عيدان", 0.01], ["سكر", 0.01]] },
    "Classic Tea": { price: 25, category: "Hot Drinks", ingredients: [["شاي باكت", 1.0], ["سكر", 0.05]] },
    "Golden Tea": { price: 30, category: "Hot Drinks", ingredients: [["شاي سايب", 0.005], ["نعناع فريش", 0.5], ["سكر", 0.05], ["قرنفل", 0.005]] },
    "Milk Tea": { price: 35, category: "Hot Drinks", ingredients: [["شاي باكت", 1.0], ["سكر", 0.05], ["لبن", 0.05]] },
    "Flavored Tea": { price: 30, category: "Hot Drinks", ingredients: [["شاي نكهات", 1.0], ["سكر", 0.05]] },
    "Flavored Milk Tea": { price: 40, category: "Hot Drinks", ingredients: [["شاي نكهات", 1.0], ["لبن", 0.05], ["سكر", 0.05]] },
    "Herbal Tea": { price: 30, category: "Hot Drinks", ingredients: [["اعشاب باكت", 1.0], ["سكر", 0.05]] },
    "Herbal Cocktail": { price: 50, category: "Hot Drinks", ingredients: [["اعشاب باكت", 2.0], ["قرفه عيدان", 0.01], ["عسل", 0.02], ["نعناع فريش", 0.5], ["ليمون قطع", 1.0]] },
    "Molten Cake": { price: 70, category: "Desserts", ingredients: [["مولتن كيك", 1.0], ["ايس كريم", 0.07], ["سما نوتيلا", 0.02], ["سما وايت", 0.01]] },
    "Cheesecake": { price: 70, category: "Desserts", ingredients: [["تشيز كيك", 1.0], ["سما فسدق", 0.02], ["سما وايت", 0.01]] },
    "Brownies": { price: 65, category: "Desserts", ingredients: [["براونيز", 1.0], ["ايس كريم", 0.07], ["صوص شوكليت", 0.02]] },
    "Waffle Nutella": { price: 75, category: "Desserts", ingredients: [["سما نوتيلا", 0.05], ["ايس كريم", 0.07], ["عجينه وافل", 1.0], ["سما وايت", 0.01]] },
    "Waffle Four Seasons": { price: 85, category: "Desserts", ingredients: [["صوص شوكليت", 0.02], ["عجينه وافل", 1.0], ["ايس كريم", 0.07], ["سما نوتيلا", 0.03], ["سما وايت", 0.01]] },
    "Classic Mojito": { price: 60, category: "Mojito", ingredients: [["كان", 1], ["ليمون قطع", 1], ["نعناع فريش", 0.5], ["سيرب موهيتو", 0.01]] },
    "Mix Berry Mojito": { price: 65, category: "Mojito", ingredients: [["كان", 1.0], ["سيرب موهيتو", 0.01], ["نعناع فريش", 0.5], ["ليمون قطع", 1.0], ["توبينج بيري", 0.01], ["توبينج راس بيري", 0.01]] },
    "Strawberry Mojito": { price: 65, category: "Mojito", ingredients: [["كان", 1.0], ["ليمون قطع", 1.0], ["سيرب موهيتو", 0.01], ["توبينج فراوله", 0.02], ["نعناع فريش", 0.5]] },
    "Passion Fruit Mojito": { price: 70, category: "Mojito", ingredients: [["كان", 1.0], ["سيرب موهيتو", 0.01], ["نعناع فريش", 0.5], ["توبينج باشون فروت", 0.02], ["ليمون قطع", 1.0]] },
    "Blue Sky Mojito": { price: 75, category: "Mojito", ingredients: [["كان", 1.0], ["سيرب موهيتو", 0.01], ["ليمون قطع", 1.0], ["سيرب بلوكراساو", 0.01], ["توبينج بيري", 0.02], ["نعناع فريش", 0.5]] },
    "Mango Mojito": { price: 70, category: "Mojito", ingredients: [["كان", 1.0], ["ليمون قطع", 1.0], ["سيرب موهيتو", 0.01], ["توبينج مانجو", 0.02], ["تلج", 1.0], ["نعناع فريش", 0.5]] },
    "Cherry Mojito": { price: 70, category: "Mojito", ingredients: [["كان", 1.0], ["تلج", 1.0], ["ليمون قطع", 1.0], ["سيرب موهيتو", 0.01], ["سيرب شيري", 0.02], ["نعناع فريش", 0.5]] },
    "Peach Mojito": { price: 65, category: "Mojito", ingredients: [["كان", 1], ["ليمون قطع", 1], ["نعناع فريش", 0.5], ["سيرب موهيتو", 0.01], ["خوخ فروزين", 0.02]] },
    "Red Bull Mojito": { price: 90, category: "Mojito", ingredients: [["ريدبول", 1.0], ["ليمون قطع", 1.0], ["اكسترا توبينج", 0.02], ["نعناع فريش", 0.5], ["سيرب موهيتو", 0.01]] },
    "Water": { price: 10, category: "Soft Drinks", ingredients: [["مياه ص", 1]] },
    "Soft Soda": { price: 40, category: "Soft Drinks", ingredients: [["كان", 1]] },
    "Fayrouz": { price: 45, category: "Soft Drinks", ingredients: [["فيروز", 1]] },
    "Redbull": { price: 80, category: "Soft Drinks", ingredients: [["ريدبول", 1]] },
    "Milk": { price: 15, category: "Extras", ingredients: [["لبن", 0.1]] },
    "Honey": { price: 15, category: "Extras", ingredients: [["عسل", 0.02]] },
    "Nuts": { price: 20, category: "Extras", ingredients: [["مكسرات", 0.02]] },
    "Sauce": { price: 20, category: "Extras", ingredients: [["صوص شوكليت", 0.02]] },
    "Ice Cream": { price: 15, category: "Extras", ingredients: [["ايس كريم", 0.05]] },
    "Espresso Shot": { price: 20, category: "Extras", ingredients: [["اسبريسو", 0.007]] },
    "Maasel": { price: 20, category: "Shisha", ingredients: [["معسل مزايا", 0.02]] },
    "Moroccan": { price: 40, category: "Shisha", ingredients: [["معسل مزايا", 0.02]] },
    "Moroccan Flavors": { price: 45, category: "Shisha", ingredients: [["معسل فاخر", 0.02]] },
    "Premium Shisha": { price: 65, category: "Shisha", ingredients: [["معسل فاخر", 0.03]] },
    "Glitch Special Shisha": { price: 85, category: "Shisha", ingredients: [["معسل دندش", 0.03]] },
    "Extra Hose (Regular)": { price: 10, category: "Shisha", ingredients: [] },
    "Extra Hose (Ice)": { price: 20, category: "Shisha", ingredients: [] }
  };
}

// Supplier Purchase Invoice + Supplier Ledger system. Deliberately
// separate from the general cash Ledger's Unpaid Expenses/Settle flow
// — a supplier account is a running balance across many invoices and
// many partial payments, not a single debt settled in one action.
// Cash invoices still create a normal Ledger entry (so drawer math
// stays correct everywhere else); deferred ones only affect the
// supplier's running balance, never the Ledger.
function submitPurchaseInvoice_(body) {
  const items = Array.isArray(body.items) ? body.items : [];
  if (!body.supplierId || items.length === 0) {
    return { ok: false, error: "Select a supplier and add at least one item." };
  }
  if (body.paymentType === "cash") {
    const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
    if (validSources.indexOf(body.paymentSource) === -1) {
      return { ok: false, error: "Select a payment source for a cash invoice." };
    }
  }

  const materials = readObjects_("RawMaterials");
  const materialById = {};
  materials.forEach(function (m) { materialById[m.id] = m; });

  // A line item is "tracked" (بند مخزني) whenever it carries a
  // materialId -- it's picked from the materials dropdown and updates
  // stock below. Without one, it's "non-tracked" (بند غير مخزني): a
  // free-typed custom expense (cleaning supplies, maintenance, etc.)
  // that still counts toward totalAmount/the supplier's balance but
  // never creates a Batches row or touches RawMaterials, so it can
  // never show up in a shift's physical-count/discrepancy audit.
  let totalAmount = 0;
  const preparedItems = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const qty = Number(it.qty);
    const unitPrice = Number(it.unitPrice);
    if (!(qty > 0) || !(unitPrice >= 0)) return { ok: false, error: "Every line item needs a valid quantity and unit price." };
    const subtotal = qty * unitPrice;
    totalAmount += subtotal;
    if (it.materialId) {
      const material = materialById[it.materialId];
      if (!material) return { ok: false, error: "One of the selected materials no longer exists." };
      preparedItems.push({ tracked: true, materialId: it.materialId, materialName: material.name, qty: qty, unitPrice: unitPrice, subtotal: subtotal });
    } else {
      const itemName = String(it.itemName || "").trim();
      if (!itemName) return { ok: false, error: "Enter a name for the non-stock item, or select a material." };
      preparedItems.push({ tracked: false, materialId: null, materialName: itemName, qty: qty, unitPrice: unitPrice, subtotal: subtotal });
    }
  }
  // A zero-total invoice is never legitimate (a blank unit price used to
  // coerce to 0 and save as EGP 0.00) -- refuse it outright rather than
  // writing an empty invoice/Ledger entry.
  if (!(totalAmount > 0)) return { ok: false, error: "The invoice total can't be 0.00 — check the quantities and unit prices." };

  const now = Date.now();
  const invoiceId = newId_("pinv");
  const paymentType = body.paymentType === "cash" ? "cash" : "deferred";
  const paymentSource = paymentType === "cash" ? body.paymentSource : null;
  // body.invoiceDate is either a plain "yyyy-MM-dd" string (the normal
  // case -- the admin picks a date, never a raw timestamp) or a legacy
  // numeric epoch from an older client build. resolveDateInput_ handles
  // both, anchoring a date string at Cairo noon rather than parsing it
  // as local midnight in whatever timezone happens to execute this.
  const invoiceTs = resolveDateInput_(body.invoiceDate, now);

  appendObject_("PurchaseInvoices", {
    id: invoiceId, supplierId: body.supplierId, supplierName: body.supplierName || "",
    invoiceDate: invoiceTs, paymentType: paymentType, totalAmount: totalAmount, createdAt: now,
    createdBy: body.username, paymentSource: paymentSource,
  });

  const cashLedgerEntryId = paymentType === "cash" ? newId_("ledg") : null;

  preparedItems.forEach(function (it) {
    appendObject_("PurchaseInvoiceItems", {
      id: newId_("pinvitem"), invoiceId: invoiceId, materialId: it.materialId, materialName: it.materialName,
      qty: it.qty, unitPrice: it.unitPrice, subtotal: it.subtotal,
    });
    // Non-stock line: the cost is already folded into totalAmount above
    // (and therefore into the invoice/Ledger/supplier-balance amount
    // below) -- it just never arrives as physical stock, so no Batches
    // row and no RawMaterials cost update.
    if (!it.tracked) return;
    appendObject_("Batches", {
      id: newId_("batch"), materialId: it.materialId, supplierId: body.supplierId,
      qtyPurchased: it.qty, qtyRemaining: it.qty, unitCost: it.unitPrice, purchasedAt: now, source: "supplierInvoice",
      invoiceId: invoiceId, ledgerId: cashLedgerEntryId,
    });
    updateObjectById_("RawMaterials", it.materialId, { unitCost: it.unitPrice, lastPurchaseCost: it.unitPrice });
  });

  let ledgerEntryId = null;
  if (paymentType === "cash") {
    ledgerEntryId = cashLedgerEntryId;
    // A Monthly Payment invoice is never tied to a shift's drawer,
    // regardless of what shiftId the client happened to send -- same
    // forcing rule as every other entry-creation point.
    const invoiceExpenseScope = paymentSource === "monthly_payment" ? "monthly" : "daily_shift";
    const invoiceResolvedShiftId = invoiceExpenseScope === "monthly" ? null : (body.shiftId || null);
    appendObject_("Ledger", {
      id: ledgerEntryId, ts: now, amount: totalAmount, direction: "outflow", type: "supplierInvoice",
      // Monthly Payment invoices are labeled as the fixed/overhead
      // monthly cost they are treated as (shown under this category in
      // Reports > Fixed Monthly Costs). Routing is driven by expenseScope
      // + shiftId: null above, not by this label; type stays
      // "supplierInvoice" so supplier-balance logic is unaffected.
      category: paymentSource === "monthly_payment" ? "Supplier Payment / Fixed Overhead" : "Supplier Invoice", description: "Invoice from " + (body.supplierName || "supplier") + " (" + preparedItems.length + " item" + (preparedItems.length === 1 ? "" : "s") + ")",
      supplierId: body.supplierId, staffUsername: body.username, status: "approved", receiptUrl: null,
      paidFromDrawer: paymentSource === "cash_drawer", shiftId: invoiceResolvedShiftId, materialId: null,
      qty: null, unitCost: null, paymentSource: paymentSource, paymentStatus: "paid", expenseScope: invoiceExpenseScope,
      // The admin already picks an explicit Invoice Date on this form
      // (any past date, not just "today") -- that's the authoritative
      // source of which business day this expense belongs to, used
      // directly here instead of "now"/the active shift's day.
      expenseDate: formatDateLabel_(invoiceTs),
    });
  }

  return { ok: true, invoiceId: invoiceId, totalAmount: totalAmount, itemCount: preparedItems.length, paymentType: paymentType, ledgerEntryId: ledgerEntryId };
}

// السلف والخصومات الشهرية — a staff/supplier advance or monthly loan
// (سُلفة / سداد مقدم). Deliberately the simplest possible record (a
// single Ledger entry, no running-balance table like SupplierPayments
// has) -- there's no "settling" step; the advance IS the transaction.
// Always:
//   - shiftId: null, paidFromDrawer: false -- NEVER tied to a shift or
//     drawer. مستقلة تماماً عن إيراد اليوم: giving a staff advance must
//     never show up as a discrepancy on whoever's shift happens to be
//     open at the time.
//   - expenseScope: "monthly" -- excluded from isOperationalExpense
//     (Reports.tsx) entirely, and from Daily Expenses. Counted only in
//     computeMonthFinancials' "إجمالي السلف والخصومات الشهرية" line,
//     subtracted from Net Profit at month-end.
// body.date (plain YYYY-MM-DD, no time-of-day) lets an admin log an
// advance for an earlier date within the same open month; defaults to
// today when omitted.
function recordStaffAdvance_(body) {
  if (!body.recipientName || !(Number(body.amount) > 0)) {
    return { ok: false, error: "Enter a recipient name and a valid amount." };
  }
  if (body.date && !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return { ok: false, error: "Invalid date." };
  // Payment source: "monthly_payment" (default -- خصم من إيراد الشهر,
  // never touches a drawer) or "cash_drawer" (paid out of the ACTIVE
  // shift's till, so it reduces that shift's Expected Cash and shows in
  // its shift expenses, but is still deducted from P&L only once, via
  // the Monthly Advances line -- isOperationalExpense excludes
  // staffAdvance, so there's no double count).
  const fromDrawer = body.paymentSource === "cash_drawer";
  let ts;
  let shiftId = null;
  if (fromDrawer) {
    const st = getState_();
    if (!st.activeShiftId) return { ok: false, error: "No active shift — open a shift before paying an advance from the cash drawer, or choose Monthly Revenue." };
    shiftId = st.activeShiftId;
    ts = Date.now(); // cash leaves the drawer now, never backdated
  } else {
    // cairoMiddayTimestamp_, not new Date(body.date + "T00:00:00") -- see
    // that helper's comment for the date-shifting bug this avoids.
    ts = body.date ? cairoMiddayTimestamp_(body.date) : Date.now();
    if (isNaN(ts)) return { ok: false, error: "Invalid date." };
  }
  const entry = {
    id: newId_("ledg"), ts: ts, amount: Number(body.amount), direction: "outflow", type: "staffAdvance",
    category: "Staff Advance / سلف العاملين",
    description: "سلفة - " + body.recipientName + (body.reason ? " — " + body.reason : ""),
    supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
    paidFromDrawer: fromDrawer, shiftId: shiftId, materialId: null, qty: null, unitCost: null,
    paymentSource: fromDrawer ? "cash_drawer" : "monthly_payment", paymentStatus: "paid",
    expenseDate: fromDrawer ? expenseDateForShift_(shiftId, ts) : formatDateLabel_(ts),
    expenseScope: fromDrawer ? "daily_shift" : "monthly",
  };
  appendObject_("Ledger", entry);
  return { ok: true, entry: entry, shiftId: shiftId, fromDrawer: fromDrawer };
}

// Settling a deferred ("آجل") supplier invoice — خيارات طريقة الخصم
// (expenseScope) decides WHOSE cash this comes out of:
//   "daily_shift"  — خصم من إيراد اليوم (شيفت حالي): comes out of
//      today's active shift, same as any other same-day expense. If
//      paid in cash, it reduces that shift's Expected Drawer Cash
//      exactly like a normal drawer expense would.
//   "monthly"      — خصم من إيراد/أرباح الشهر: deliberately NOT tied
//      to any shift and NEVER reduces a shift's Expected Drawer —
//      the cashier closing today's till shouldn't see a discrepancy
//      for money that came out of the business's monthly cash, not
//      their drawer. It still fully counts against this month's
//      P&L/Net Revenue (via isSettledSupplierPayment_'s cash-basis,
//      ts-based matching on the frontend, independent of shiftId).
// Defaults to "daily_shift" if omitted, for backward compatibility
// with any already-queued request from before this field existed.
//
// category is now ALWAYS the fixed bilingual string below, regardless
// of expenseScope -- expenseScope (daily_shift vs monthly) already
// carries the "which cash" distinction as its own field/column, so the
// category no longer needs to double up as that signal too. This also
// gives every settled debt payment a single, searchable category for
// Reports.tsx's Expenses History, matching the exact wording asked for.
//
// expenseDate is now ALWAYS set explicitly at creation (previously left
// unset, relying entirely on the ts-based fallback branch of
// expenseMatchesRange_/expenseMatchesMonth_ in Reports.tsx) -- bound to
// whichever shift was actually active at the moment of payment via
// expenseDateForShift_, which is what makes the payment immediately
// show up under Reports -> Expenses History for that exact business
// day instead of "No expenses logged on this date". Deliberately uses
// the RAW incoming body.shiftId for this date computation (not
// resolvedShiftId, which is nulled for "monthly" scope purely to keep
// that payment out of the shift's OWN drawer reconciliation) -- the
// business-date label should reflect reality (which shift was open)
// independently of whether this payment also counts against that
// shift's drawer.
const SUPPLIER_DEBT_PAYMENT_CATEGORY_ = "Supplier Debt Payment / سداد فاتورة آجل";
function recordSupplierPayment_(body) {
  if (!body.supplierId || !(Number(body.amount) > 0)) {
    return { ok: false, error: "Select a supplier and enter a valid amount." };
  }
  const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
  if (validSources.indexOf(body.paymentSource) === -1) {
    return { ok: false, error: "Select a payment source." };
  }
  if (body.paymentDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate)) {
    return { ok: false, error: "Invalid payment date." };
  }
  // Monthly Payment is always monthly scope on its own -- the client
  // never gets a say here, same forcing rule as every other
  // entry-creation point. out_of_pocket keeps its existing optional
  // toggle; cash_drawer always stays daily_shift.
  const expenseScope = body.paymentSource === "monthly_payment" ? "monthly" : body.paymentSource === "out_of_pocket" && body.expenseScope === "monthly" ? "monthly" : "daily_shift";
  const supplier = readObjects_("Suppliers").find(function (s) { return s.id === body.supplierId; });
  const supplierName = supplier ? supplier.name : "Supplier";
  // Optional — the admin may pick a specific outstanding deferred
  // invoice this payment is settling, purely for the paper trail
  // (folded into the description + stored on both rows); the
  // supplier's running balance itself stays undifferentiated.
  const invoice = body.invoiceId
    ? readObjects_("PurchaseInvoices").find(function (i) { return i.id === body.invoiceId && i.supplierId === body.supplierId; })
    : null;
  const invoiceRef = invoice ? (invoice.referenceNumber || ("#" + invoice.id.slice(-6))) : null;
  const now = Date.now();
  const paymentId = newId_("spay");
  const ledgerEntryId = newId_("ledg");
  // Daily Shift Expense binds to whichever shift is actually active right
  // now (passed up from the client's current state) and, if paid in cash,
  // deducts from that shift's drawer. Monthly Consolidated Expense is
  // deliberately untied from any shift and never touches drawer math,
  // however it was paid.
  const resolvedShiftId = expenseScope === "monthly" ? null : (body.shiftId || null);
  const paidFromDrawer = expenseScope === "monthly" ? false : body.paymentSource === "cash_drawer";
  // paymentDate is a plain "yyyy-MM-dd" the admin picked (defaults to
  // today on the client, but can be backdated for a past shift or a
  // late-logged transaction) -- same reasoning as resolveDateInput_'s
  // other callers (submitPurchaseInvoice_/recordStaffAdvance_): anchor
  // it at Cairo NOON via cairoMiddayTimestamp_, never via a raw
  // new Date()/toISOString() parse, so no execution-timezone drift can
  // push it onto the wrong calendar day. When given, it overrides both
  // the ledger ts and expenseDate outright, same as a Supplier Invoice
  // date does -- a date the admin explicitly picked should win over
  // whatever shift happens to be active, not just nudge it.
  const paymentTs = body.paymentDate ? cairoMiddayTimestamp_(body.paymentDate) : now;
  appendObject_("SupplierPayments", {
    id: paymentId, supplierId: body.supplierId, ts: paymentTs, amount: Number(body.amount),
    paymentSource: body.paymentSource, note: body.note || "", recordedBy: body.username,
    // Stored so a future delete can find and remove exactly this
    // expense entry, rather than guessing by matching fields.
    ledgerEntryId: ledgerEntryId,
    invoiceId: body.invoiceId || null,
  });
  appendObject_("Ledger", {
    id: ledgerEntryId, ts: paymentTs, amount: Number(body.amount), direction: "outflow", type: "supplierPayment",
    category: SUPPLIER_DEBT_PAYMENT_CATEGORY_,
    description: "سداد فاتورة آجلة - " + supplierName + (invoiceRef ? " — Invoice " + invoiceRef : "") + (body.note ? " — " + body.note : ""),
    supplierId: body.supplierId, staffUsername: body.username, status: "approved", receiptUrl: null,
    paidFromDrawer: paidFromDrawer, shiftId: resolvedShiftId, materialId: null,
    qty: null, unitCost: null, paymentSource: body.paymentSource, paymentStatus: "paid",
    expenseScope: expenseScope,
    expenseDate: body.paymentDate ? formatDateLabel_(paymentTs) : expenseDateForShift_(body.shiftId || null, now),
    linkedPaymentId: paymentId,
    invoiceId: body.invoiceId || null,
  });
  return { ok: true, paymentId: paymentId, ledgerEntryId: ledgerEntryId, shiftId: resolvedShiftId };
}

// A payment is a pure cash transaction reducing the supplier's debt —
// unlike an invoice, it never touches stock, so there's no
// "already consumed" safety check needed here at all. Removes the
// payment and its linked Ledger expense entry together.
function deleteSupplierPayment_(paymentId) {
  const payment = readObjects_("SupplierPayments").find(function (p) { return p.id === paymentId; });
  if (!payment) return { ok: false, error: "Payment not found." };
  if (payment.ledgerEntryId) deleteObjectById_("Ledger", payment.ledgerEntryId);
  deleteObjectById_("SupplierPayments", paymentId);
  return { ok: true, supplierId: payment.supplierId };
}

// Bulk clear of every settled supplier payment ever recorded.
// Deliberately Ledger-first, not SupplierPayments-first: the Expenses
// Ledger UI reads directly from Ledger entries with type
// "supplierPayment", so clearing has to target that table directly to
// guarantee nothing is left behind, even a payment record that
// somehow has no matching SupplierPayments row. Also removes the
// corresponding SupplierPayments row for each one, for consistency.
// Deliberately explicit-trigger-only (never run automatically): this
// deletes real financial history, so it exists purely as an admin
// tool for correcting a specific known problem (payments mistakenly
// recorded that were never actually paid), not as something that
// runs on app launch or as part of any reset flow.
function clearExpensesLedger_() {
  const ledgerEntries = readObjects_("Ledger").filter(function (l) { return l.type === "supplierPayment"; });
  const payments = readObjects_("SupplierPayments");
  let totalCleared = 0;
  ledgerEntries.forEach(function (l) {
    deleteObjectById_("Ledger", l.id);
    totalCleared += Number(l.amount) || 0;
    const matchingPayment = payments.find(function (p) { return p.ledgerEntryId === l.id; });
    if (matchingPayment) deleteObjectById_("SupplierPayments", matchingPayment.id);
  });
  return { ok: true, count: ledgerEntries.length, totalCleared: totalCleared, clearedRecords: ledgerEntries };
}

function getSupplierBalances_() {
  const invoices = readObjects_("PurchaseInvoices");
  const payments = readObjects_("SupplierPayments");
  const balances = {};
  invoices.forEach(function (inv) {
    if (inv.paymentType !== "deferred") return;
    balances[inv.supplierId] = (balances[inv.supplierId] || 0) + Number(inv.totalAmount);
  });
  payments.forEach(function (p) {
    balances[p.supplierId] = (balances[p.supplierId] || 0) - Number(p.amount);
  });
  return balances;
}

function getSupplierLedger_(supplierId) {
  const invoices = readObjects_("PurchaseInvoices").filter(function (i) { return i.supplierId === supplierId; });
  const payments = readObjects_("SupplierPayments").filter(function (p) { return p.supplierId === supplierId; });
  const invoiceItems = readObjects_("PurchaseInvoiceItems");

  const entries = [];
  invoices.forEach(function (inv) {
    const items = invoiceItems.filter(function (it) { return it.invoiceId === inv.id; });
    const itemDesc = items.map(function (it) { return it.materialName + " x" + it.qty; }).join(", ");
    entries.push({
      ts: Number(inv.invoiceDate) || Number(inv.createdAt), type: "invoice", description: "Invoice — " + itemDesc,
      amount: Number(inv.totalAmount), debit: inv.paymentType === "deferred" ? Number(inv.totalAmount) : 0,
      credit: 0, paymentType: inv.paymentType, id: inv.id,
      invoiceDate: Number(inv.invoiceDate) || Number(inv.createdAt),
      paymentSource: inv.paymentSource || null,
      referenceNumber: inv.referenceNumber || null,
      supplierId: inv.supplierId || null,
      items: items.map(function (it) { return { id: it.id, materialId: it.materialId, materialName: it.materialName, qty: Number(it.qty), unitPrice: Number(it.unitPrice) }; }),
    });
  });
  payments.forEach(function (p) {
    entries.push({
      ts: Number(p.ts), type: "payment", description: "سداد فاتورة آجلة" + (p.note ? " — " + p.note : ""),
      amount: Number(p.amount), debit: 0, credit: Number(p.amount), paymentType: null, id: p.id,
      invoiceId: p.invoiceId || null,
    });
  });
  entries.sort(function (a, b) { return a.ts - b.ts; });

  let running = 0;
  const withBalance = entries.map(function (e) {
    running += e.debit - e.credit;
    return Object.assign({}, e, { runningBalance: running });
  });

  return { entries: withBalance.reverse(), currentBalance: running };
}

// Edit/delete for procurement records — see procurement-edit.js on the
// local server for the full reasoning. Core safety rule: if a
// purchase's stock has already been touched by a later sale/waste
// (qtyRemaining !== qtyPurchased), editing/deleting it is blocked.
function findLinkedBatch_(ledgerId) {
  const batches = readObjects_("Batches");
  for (let i = 0; i < batches.length; i++) {
    if (batches[i].ledgerId === ledgerId) return batches[i];
  }
  return null;
}
function batchIsUntouched_(batch) {
  return Math.abs(Number(batch.qtyRemaining) - Number(batch.qtyPurchased)) < 1e-9;
}

// One-time migration: café's local database is the authoritative
// source, this REPLACES all business data on the cloud with what was
// exported from it — see exportAllData on the local server for what's
// included. Accounts are the one exception: MERGED, not replaced,
// so an existing cloud-only login (e.g. the owner's web account) is
// never silently overwritten or locked out. Password hashes are
// plain SHA-256 hex on both systems by design, so they copy across
// directly — no password reset needed for migrated accounts.
const IMPORT_TABLE_NAMES = [
  "RawMaterials", "Suppliers", "RecurringExpenses", "Batches", "Ledger",
  "VoidRequests", "ActivityLogs", "Sessions", "Shifts", "StaffOrders",
  "StaffMembers", "StaffAllowanceUsage", "EventBookings",
  "RestockLog", "BusinessDays", "WasteInvoices", "InventorySnapshots",
  "PurchaseInvoices", "PurchaseInvoiceItems", "SupplierPayments",
];

// Merges every account from the migration payload into the cloud's
// own Accounts sheet -- never overwrites an existing username, only
// adds ones that don't exist yet. Also defensively scans every
// imported table for any OTHER username reference (staffUsername,
// actorUsername, cashierUsername, createdBy, recordedBy, etc.) that
// isn't covered by payload.accounts at all -- e.g. a local user who
// was since deleted, but whose historical shifts/ledger entries still
// reference their username. Each one gets a real, placeholder account
// with a random unusable password (never a real login) so no imported
// record is ever left pointing at a username the cloud has never
// heard of. Returns how many accounts were newly added, real ones and
// placeholders combined.
function upsertAccountsFromPayload_(payload) {
  const { sheet, rows } = accountsRows_();
  const existingUsernames = {};
  rows.forEach(function (r) { if (r[0]) existingUsernames[r[0]] = true; });
  let accountsAdded = 0;

  (Array.isArray(payload.accounts) ? payload.accounts : []).forEach(function (acc) {
    if (existingUsernames[acc.username]) return;
    sheet.appendRow([acc.username, acc.passwordHash, acc.role]);
    existingUsernames[acc.username] = true;
    accountsAdded++;
  });

  // Every field, per table, that could hold a username reference to a
  // real system user (not a customer name, supplier name, etc.).
  const USERNAME_FIELDS_BY_TABLE = {
    ActivityLogs: ["actorUsername"], Sessions: ["cashierUsername"], Shifts: ["cashierUsername"],
    Ledger: ["staffUsername"], VoidRequests: ["cashierUsername", "approvedBy"], StaffOrders: ["cashierUsername"],
    SupplierPayments: ["recordedBy"], PurchaseInvoices: ["createdBy"], EventBookings: ["createdBy"],
    DailyReconciliations: ["recordedBy"], InventorySnapshots: ["recordedBy"], WasteInvoices: ["recordedBy"],
  };
  IMPORT_TABLE_NAMES.forEach(function (tableName) {
    const fields = USERNAME_FIELDS_BY_TABLE[tableName] || [];
    const rowsForTable = payload.tables && payload.tables[tableName] ? payload.tables[tableName] : [];
    rowsForTable.forEach(function (obj) {
      fields.forEach(function (field) {
        const uname = obj[field];
        if (!uname || existingUsernames[uname]) return;
        // Placeholder role guess: an approver on a void is always an
        // admin action; everything else defaults to cashier, the
        // lower-privilege role, so a placeholder never accidentally
        // grants more access than the real account would have had.
        const guessedRole = field === "approvedBy" ? "admin" : "cashier";
        sheet.appendRow([uname, Utilities.getUuid(), guessedRole]);
        existingUsernames[uname] = true;
        accountsAdded++;
      });
    });
  });

  return accountsAdded;
}

// Google Sheets rejects any single cell over 50,000 characters
// outright -- this is the actual point where that limit can be hit,
// regardless of which table, field, or historical bug produced an
// oversized value. Defensive on top of (not instead of) fixing the
// specific known cause -- this exists so an import can never again
// die completely over ONE oversized cell somewhere in months of
// accumulated data; it just loses detail on that one value instead.
var SHEET_CELL_CHAR_LIMIT = 49000;
function truncateForSheetCell_(value) {
  if (typeof value !== "string" || value.length <= SHEET_CELL_CHAR_LIMIT) return value;
  return value.slice(0, SHEET_CELL_CHAR_LIMIT - 40) + "...[truncated, too long to import]";
}

function importAllData_(payload) {
  const summary = {};

  IMPORT_TABLE_NAMES.forEach(function (tableName) {
    try {
      const rows = payload.tables && payload.tables[tableName] ? payload.tables[tableName] : [];
      const headers = sheetObjectHeaders_(tableName);
      const sheet = getSheet_(tableName);
      ensureHeaders_(sheet, headers);

      // Clear existing DATA rows only — row 1 (headers) stays untouched.
      const lastRow = sheet.getLastRow();
      if (lastRow > 1) {
        sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).clearContent();
      }

      if (rows.length > 0) {
        const values = rows.map(function (obj) {
          return headers.map(function (h) { return obj[h] === undefined || obj[h] === null ? "" : truncateForSheetCell_(obj[h]); });
        });
        sheet.getRange(2, 1, values.length, headers.length).setValues(values);
      }
      summary[tableName] = rows.length;
    } catch (e) {
      // Re-thrown WITH the table name attached — without this, a cell-
      // size (or any other) error here shows up as a bare, unlocatable
      // "Exception: ..." with no way to tell which of the ~20 imported
      // tables actually caused it.
      throw new Error("Importing table '" + tableName + "': " + (e instanceof Error ? e.message : String(e)));
    }
  });

  // App state — menu, rooms, active shift, etc. Already stripped of
  // computed-only fields (stock, sessions, businessDays) by the local
  // server's own getState_ before export, so this is safe to write
  // as-is. setState_ itself splits this across multiple rows if it's
  // too large for one cell.
  if (payload.appState) {
    try {
      setState_(payload.appState);
    } catch (e) {
      throw new Error("Saving appState: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  return { ok: true, tableSummary: summary };
}

function deletePurchase_(ledgerId) {
  const entry = readObjects_("Ledger").find(function (l) { return l.id === ledgerId; });
  if (!entry) return { ok: false, error: "Entry not found." };

  const batch = findLinkedBatch_(ledgerId);
  if (batch && !batchIsUntouched_(batch)) {
    const used = Number(batch.qtyPurchased) - Number(batch.qtyRemaining);
    return { ok: false, error: "Can't delete — " + used + " of the " + batch.qtyPurchased + " purchased has already been used in sales or waste. Nothing was changed." };
  }

  if (batch) deleteObjectById_("Batches", batch.id);
  deleteObjectById_("Ledger", ledgerId);
  return { ok: true, materialId: entry.materialId || null };
}

function updatePurchase_(body) {
  const entry = readObjects_("Ledger").find(function (l) { return l.id === body.ledgerId; });
  if (!entry) return { ok: false, error: "Entry not found." };

  const qtyChanging = body.qty !== undefined && Number(body.qty) !== Number(entry.qty);
  const costChanging = body.unitCost !== undefined && Number(body.unitCost) !== Number(entry.unitCost);
  const batch = findLinkedBatch_(body.ledgerId);

  const newQty = qtyChanging ? Number(body.qty) : Number(entry.qty);
  const newCost = costChanging ? Number(body.unitCost) : Number(entry.unitCost);

  // Delta-based, not blanket — see the identical comment on the local
  // server's version of this function for the full reasoning.
  let usedFromBatch = 0;
  if (qtyChanging && batch) {
    usedFromBatch = Number(batch.qtyPurchased) - Number(batch.qtyRemaining);
    if (newQty < usedFromBatch - 1e-9) {
      return { ok: false, error: "Can't reduce quantity below " + usedFromBatch + " — that much has already been used. Enter at least " + usedFromBatch + ", or delete this entry instead." };
    }
  }

  const ledgerPatch = {};
  if (body.description !== undefined) ledgerPatch.description = body.description;
  if (body.category !== undefined) ledgerPatch.category = body.category;
  if (body.supplierId !== undefined) ledgerPatch.supplierId = body.supplierId;
  if (qtyChanging) ledgerPatch.qty = newQty;
  if (costChanging) ledgerPatch.unitCost = newCost;
  if (qtyChanging || costChanging) ledgerPatch.amount = newQty * newCost;

  updateObjectById_("Ledger", body.ledgerId, ledgerPatch);
  if (batch && (qtyChanging || costChanging)) {
    const newRemaining = qtyChanging ? (newQty - usedFromBatch) : Number(batch.qtyRemaining);
    updateObjectById_("Batches", batch.id, { qtyPurchased: newQty, qtyRemaining: newRemaining, unitCost: newCost });
  }
  return { ok: true };
}

function deleteSupplierInvoice_(invoiceId) {
  const invoice = readObjects_("PurchaseInvoices").find(function (i) { return i.id === invoiceId; });
  if (!invoice) return { ok: false, error: "Invoice not found." };

  const batches = readObjects_("Batches").filter(function (b) { return b.invoiceId === invoiceId; });
  const touched = batches.filter(function (b) { return !batchIsUntouched_(b); });
  if (touched.length > 0) {
    const items = readObjects_("PurchaseInvoiceItems").filter(function (it) { return it.invoiceId === invoiceId; });
    const names = touched.map(function (b) {
      const item = items.find(function (it) { return it.materialId === b.materialId; });
      return item ? item.materialName : b.materialId;
    });
    return { ok: false, error: "Can't delete — some items on this invoice have already been used: " + names.join(", ") + ". Nothing was changed." };
  }

  const linkedLedgerId = batches.length > 0 ? batches[0].ledgerId : null;
  batches.forEach(function (b) { deleteObjectById_("Batches", b.id); });
  readObjects_("PurchaseInvoiceItems").filter(function (it) { return it.invoiceId === invoiceId; }).forEach(function (it) { deleteObjectById_("PurchaseInvoiceItems", it.id); });
  if (linkedLedgerId) deleteObjectById_("Ledger", linkedLedgerId);
  deleteObjectById_("PurchaseInvoices", invoiceId);

  return { ok: true, supplierId: invoice.supplierId };
}

// Admin-only, per explicit request — bypasses the "already used" safety
// check that deleteSupplierInvoice_ enforces above. See the local
// server's identical function for the full reasoning.
function forceDeleteSupplierInvoice_(invoiceId) {
  const invoice = readObjects_("PurchaseInvoices").find(function (i) { return i.id === invoiceId; });
  if (!invoice) return { ok: false, error: "Invoice not found." };

  const batches = readObjects_("Batches").filter(function (b) { return b.invoiceId === invoiceId; });
  const linkedLedgerId = batches.length > 0 ? batches[0].ledgerId : null;
  batches.forEach(function (b) { deleteObjectById_("Batches", b.id); });
  readObjects_("PurchaseInvoiceItems").filter(function (it) { return it.invoiceId === invoiceId; }).forEach(function (it) { deleteObjectById_("PurchaseInvoiceItems", it.id); });
  if (linkedLedgerId) deleteObjectById_("Ledger", linkedLedgerId);
  deleteObjectById_("PurchaseInvoices", invoiceId);

  return { ok: true, supplierId: invoice.supplierId };
}

// Edits a supplier invoice: invoiceDate, paymentType/paymentSource, and
// each line item's qty/unitPrice. Still respects the same
// already-touched safety check per item — editing wasn't part of the
// explicit "force" request, only deleting was. See the local server's
// identical function for the full reasoning.
function updateSupplierInvoice_(body) {
  const invoice = readObjects_("PurchaseInvoices").find(function (i) { return i.id === body.invoiceId; });
  if (!invoice) return { ok: false, error: "Invoice not found." };
  const existingItems = readObjects_("PurchaseInvoiceItems").filter(function (it) { return it.invoiceId === body.invoiceId; });
  const batches = readObjects_("Batches").filter(function (b) { return b.invoiceId === body.invoiceId; });
  const items = Array.isArray(body.items) ? body.items : [];

  // Delta-based, not blanket — see the identical comment on the local
  // server's version of this function for the full reasoning.
  const usedByItemId = {};
  for (const it of items) {
    const existing = existingItems.find(function (e) { return e.id === it.id; });
    if (!existing) return { ok: false, error: "One of the items on this invoice couldn't be found." };
    const qtyChanging = Number(it.qty) !== Number(existing.qty);
    if (qtyChanging) {
      const batch = batches.find(function (b) { return b.materialId === existing.materialId; });
      const used = batch ? Number(batch.qtyPurchased) - Number(batch.qtyRemaining) : 0;
      usedByItemId[it.id] = used;
      if (Number(it.qty) < used - 1e-9) {
        return { ok: false, error: "Can't reduce " + existing.materialName + " below " + used + " — that much has already been used. Enter at least " + used + ", or delete this item's line instead." };
      }
    }
  }

  let totalAmount = 0;
  items.forEach(function (it) {
    const existing = existingItems.find(function (e) { return e.id === it.id; });
    const qty = Number(it.qty);
    const unitPrice = Number(it.unitPrice);
    const subtotal = qty * unitPrice;
    totalAmount += subtotal;
    updateObjectById_("PurchaseInvoiceItems", it.id, { qty: qty, unitPrice: unitPrice, subtotal: subtotal });
    const batch = batches.find(function (b) { return b.materialId === existing.materialId; });
    if (batch) {
      const used = usedByItemId[it.id] !== undefined ? usedByItemId[it.id] : (Number(batch.qtyPurchased) - Number(batch.qtyRemaining));
      updateObjectById_("Batches", batch.id, { qtyPurchased: qty, qtyRemaining: qty - used, unitCost: unitPrice });
    }
  });

  // body.invoiceDate is either a plain "yyyy-MM-dd" string (the normal
  // case) or a legacy numeric epoch -- see resolveDateInput_ above for
  // why this is needed instead of trusting the raw value directly.
  const updatedInvoiceTs = body.invoiceDate !== undefined ? resolveDateInput_(body.invoiceDate, Date.now()) : undefined;

  const invoicePatch = { totalAmount: totalAmount };
  if (updatedInvoiceTs !== undefined) invoicePatch.invoiceDate = updatedInvoiceTs;
  if (body.paymentType !== undefined) invoicePatch.paymentType = body.paymentType;
  if (body.paymentSource !== undefined) invoicePatch.paymentSource = body.paymentSource;
  if (body.supplierId !== undefined) invoicePatch.supplierId = body.supplierId;
  if (body.supplierName !== undefined) invoicePatch.supplierName = body.supplierName;
  if (body.referenceNumber !== undefined) invoicePatch.referenceNumber = body.referenceNumber;
  updateObjectById_("PurchaseInvoices", body.invoiceId, invoicePatch);

  const linkedLedgerId = batches.length > 0 ? batches[0].ledgerId : null;
  if (linkedLedgerId) {
    const ledgerPatch = { amount: totalAmount };
    if (updatedInvoiceTs !== undefined) {
      ledgerPatch.ts = updatedInvoiceTs;
      // Keep expenseDate in lockstep with ts -- see the matching
      // comment on the local server's version of this function.
      ledgerPatch.expenseDate = formatDateLabel_(updatedInvoiceTs);
    }
    if (body.description !== undefined) ledgerPatch.description = body.description;
    if (body.supplierId !== undefined) ledgerPatch.supplierId = body.supplierId;
    updateObjectById_("Ledger", linkedLedgerId, ledgerPatch);
  }

  return { ok: true, supplierId: invoice.supplierId };
}


  const existingMaterials = readObjects_("RawMaterials");
  const materialIdByName = {};
  existingMaterials.forEach(function (m) { materialIdByName[m.name.trim().toLowerCase()] = m.id; });

function resetMenuAndRecipes_(username) {
  let materialsCreated = 0;
  menuResetMaterials_().forEach(function (row) {
    const name = row[0], unit = row[1], minStockAlert = row[2], unitCost = row[3];
    const key = name.trim().toLowerCase();
    if (materialIdByName[key]) return;
    const id = newId_("mat");
    appendObject_("RawMaterials", { id: id, name: name, unit: unit, minStockAlert: minStockAlert, unitCost: unitCost, openingStock: 0, category: "", storageLocation: "", lastPurchaseCost: unitCost });
    materialIdByName[key] = id;
    materialsCreated++;
  });

  const itemDefs = menuResetItems_();
  const state = getState_();
  const newMenu = [];
  const unresolved = [];
  Object.keys(itemDefs).forEach(function (name) {
    const def = itemDefs[name];
    const ingredients = [];
    def.ingredients.forEach(function (row) {
      const matName = row[0], qty = row[1];
      const id = materialIdByName[matName.trim().toLowerCase()];
      if (!id) { unresolved.push(name + " -> " + matName); return; }
      ingredients.push({ stockId: id, qty: qty });
    });
    const modifierGroupId =
      (name === "French Coffee" || name === "Turkish Coffee" || name === "Turkish Coffee Double") ? "coffeeType" :
      (def.category === "Mojito" || name === "Redbull") ? "flavorSyrup" :
      (def.category === "Desserts") ? "dessertTopping" :
      null;
    newMenu.push({ id: newId_("item"), name: name, price: def.price, category: def.category, ingredients: ingredients, staffAllowanceRole: name === "Classic Tea" ? "tea" : name === "Turkish Coffee" ? "coffee" : null, modifierGroupId: modifierGroupId });
  });
  state.menu = newMenu;
  setState_(state);

  return { ok: true, materialsCreated: materialsCreated, itemsCreated: newMenu.length, unresolved: unresolved, state: withStockView_(getState_()) };
}

function withStockView_(state) {
  if (!state) return state;
  const materials = readObjects_("RawMaterials");
  const batches = readObjects_("Batches");
  state.stock = computeStockView_(materials, batches);
  state.pendingVoidCountForActiveShift = pendingVoidCountForShift_(state.activeShiftId);
  // Sessions live in their own sheet now (see the 50,000-char single-cell
  // limit note in getState_/setState_ below) — always attach the current
  // set fresh, same pattern as stock.
  state.sessions = readSessions_();
  state.shifts = readShifts_();
  state.businessDays = readBusinessDays_();
  // Exposed so the Staff Order cart can preview which allowance a
  // selected staff member has already claimed this shift, BEFORE
  // submission — matches the exact same claim state
  // bizSubmitStaffOrder_ itself checks, so the cart preview and the
  // actual charged price can never disagree.
  state.staffAllowanceUsage = readObjects_("StaffAllowanceUsage");
  return state;
}

// Submitting a purchase/expense — a stocked batch delivery, a daily-fresh
// item, or a mid-shift purchase. Admin submissions are auto-approved
// (inventory + ledger effective immediately). Cashier submissions are
// `pending` and have NO effect until an admin approves them. A receipt
// photo is mandatory either way.
function handleSubmitExpense_(body) {
  if (!body.secret || body.secret !== getSecret_()) return json_({ error: "forbidden" });
  let role;
  try {
    role = requireRole_(body.username, ["admin", "cashier"]);
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
  if (!body.itemName) {
    return json_({ ok: false, error: "Item/expense description is required." });
  }
  // Optional Inventory Sync: ties this general/daily expense to an
  // actual Raw Material purchase (e.g. a cleaning supply or ingredient
  // bought via petty cash/out-of-pocket), so stock updates the same way
  // a Daily/Stocked Purchase does -- mirrors addFixedMonthlyCost's own
  // Inventory Sync block exactly. When a material is linked, the total
  // is always qty * unit price, never a separately-entered amount, so
  // the ledger total and the stock value booked in Batches can never
  // disagree.
  let material = null;
  let qty = null;
  let unitCost = null;
  let amount;
  if (body.materialId) {
    material = readObjects_("RawMaterials").find(function (m) { return m.id === body.materialId; });
    if (!material) return json_({ ok: false, error: "Material not found." });
    qty = Number(body.qty);
    unitCost = Number(body.unitCost);
    if (!(qty > 0)) return json_({ ok: false, error: "Enter a valid quantity for the selected material." });
    if (!(unitCost > 0)) return json_({ ok: false, error: "Enter a valid unit price for the selected material." });
    amount = qty * unitCost;
  } else {
    if (!body.amount) return json_({ ok: false, error: "Amount is required." });
    amount = Number(body.amount);
  }
  const paymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
  let paymentSource = null;
  if (paymentStatus === "paid") {
    const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
    if (validSources.indexOf(body.paymentSource) === -1) {
      return json_({ ok: false, error: "Select a payment source." });
    }
    paymentSource = body.paymentSource;
  }
  // Monthly Payment is always monthly scope on its own, never tied to
  // whichever shift happens to be active -- same forcing rule as every
  // other entry-creation point.
  const expenseScope = paymentSource === "monthly_payment" ? "monthly" : "daily_shift";
  const resolvedShiftId = expenseScope === "monthly" ? null : (body.shiftId || null);

  let receiptUrl = null;
  if (body.receiptBase64) {
    try {
      receiptUrl = uploadReceipt_(body.receiptBase64, body.receiptMimeType, "receipt-" + Date.now() + ".jpg");
    } catch (err) {
      return json_({ ok: false, error: "Receipt upload failed: " + String(err) });
    }
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const isAdmin = role === "admin";
    const ts = Date.now();
    const entry = {
      id: newId_("ledg"), ts: ts, amount: amount, direction: "outflow", type: "midShiftPurchase",
      category: body.category || "Expense", description: body.itemName + (body.notes ? " — " + body.notes : ""),
      supplierId: body.supplierId || null, staffUsername: body.username, status: isAdmin ? "approved" : "pending",
      receiptUrl: receiptUrl, paidFromDrawer: paymentStatus === "paid" && paymentSource === "cash_drawer",
      shiftId: resolvedShiftId, materialId: body.materialId || null, qty: qty, unitCost: unitCost,
      paymentSource: paymentSource, paymentStatus: paymentStatus, expenseScope: expenseScope,
      // Bound to the CURRENT ACTIVE SHIFT's own business day whenever a
      // shift is open (shift.businessDayId -> BusinessDays.label), not
      // recomputed from "now" -- see expenseDateForShift_. Falls back to
      // the timestamp only when no shift is open at all. Uses the RAW
      // body.shiftId here (not resolvedShiftId), same reasoning as
      // recordSupplierPayment_: the business-date label reflects reality
      // regardless of whether this also counts against that shift's own
      // drawer.
      expenseDate: expenseDateForShift_(body.shiftId, ts),
    };
    appendObject_("Ledger", entry);
    // Only an admin's instantly-approved expense injects stock right
    // away -- a pending cashier submission waits for approvePurchase_
    // (which already generically adds the linked Batches row for any
    // pending Ledger entry carrying materialId+qty, regardless of
    // type) to do it at approval time instead, exactly like a normal
    // material purchase.
    if (isAdmin && material) {
      appendObject_("Batches", {
        id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null,
        qtyPurchased: qty, qtyRemaining: qty, unitCost: unitCost, purchasedAt: ts,
        source: "dailyFresh", ledgerId: entry.id,
      });
      // "Most Recent Purchase Unit Cost" replaces average-cost logic
      // everywhere else in this app.
      updateObjectById_("RawMaterials", body.materialId, { unitCost: unitCost, lastPurchaseCost: unitCost });
    }
    logActivity_({
      actorUsername: body.username, actorRole: role, actionType: "EXPENSE_LOGGED", shiftId: entry.shiftId,
      description: (isAdmin ? "Logged & auto-approved" : "Submitted (pending)") + " expense: " + body.itemName + " for " + amount.toFixed(2) + " EGP (" + paymentStatus + ")"
        + (material ? " — " + qty + " " + material.unit + " of " + material.name + " added to stock" : ""),
      after: { status: entry.status, amount: amount, itemName: body.itemName, paymentStatus: paymentStatus },
    });
    return json_({ ok: true, status: entry.status, entry: entry });
  } finally {
    lock.releaseLock();
  }
}

function handleSubmitPurchase_(body) {
  if (!body.secret || body.secret !== getSecret_()) return json_({ error: "forbidden" });
  let role;
  try {
    role = requireRole_(body.username, ["admin", "cashier"]);
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
  if (!body.materialId || !body.qty || !body.unitCost) {
    return json_({ ok: false, error: "Material, quantity, and cost are required." });
  }
  const paymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
  let paymentSource = null;
  if (paymentStatus === "paid") {
    const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
    if (validSources.indexOf(body.paymentSource) === -1) {
      return json_({ ok: false, error: "Select a payment source (Cash Drawer, Out of Pocket, or Monthly Payment)." });
    }
    paymentSource = body.paymentSource;
  }
  // خيارات طريقة الخصم — Monthly Payment is always monthly scope on its
  // own, never a client-optional choice (a Cash Drawer purchase is
  // physically tied to whichever shift's drawer the cash came out of,
  // so it's always daily_shift regardless of what the client sends; Out
  // of Pocket keeps the existing optional toggle). Mirrors
  // recordSupplierPayment_ exactly.
  const expenseScope = paymentSource === "monthly_payment"
    ? "monthly"
    : paymentSource === "out_of_pocket" && body.expenseScope === "monthly"
    ? "monthly"
    : "daily_shift";

  let receiptUrl = null;
  if (body.receiptBase64) {
    try {
      receiptUrl = uploadReceipt_(body.receiptBase64, body.receiptMimeType, "receipt-" + Date.now() + ".jpg");
    } catch (err) {
      return json_({ ok: false, error: "Receipt upload failed: " + String(err) });
    }
  }

  // Admin-only backdating, mirroring submitBackdatedExpense exactly: a
  // raw-material purchase logged after the fact against an
  // already-closed shift, so it reports under that historical day
  // instead of today's.
  let targetShift = null;
  if (body.targetShiftId) {
    try {
      requireRole_(body.username, ["admin"]);
    } catch (err) {
      return json_({ ok: false, error: String(err) });
    }
    targetShift = readObjects_("Shifts").find(function (sh) { return sh.id === body.targetShiftId; });
    if (!targetShift) return json_({ ok: false, error: "Shift not found." });
    if (!targetShift.closedAt) return json_({ ok: false, error: "That shift is still open — use the normal purchase form instead, not backdating." });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const amount = Number(body.qty) * Number(body.unitCost);
    // Cashiers' restocks / supplier purchases apply immediately (stock
    // updates and negative balances clear), attributed to their username.
    const isAdmin = role === "admin" || role === "cashier";
    const ts = targetShift ? targetShift.closedAt - 1000 : Date.now();
    // Monthly Consolidated: deliberately untied from any shift and
    // never touches drawer math, exactly like
    // recordSupplierPayment_'s own expenseScope handling -- the
    // material still arrives either way, this only changes which
    // shift's (if any) cash reconciliation it's counted against.
    const resolvedShiftId = expenseScope === "monthly" ? null : (targetShift ? targetShift.id : (body.shiftId || null));
    const entry = {
      id: newId_("ledg"),
      ts: ts,
      amount: amount,
      direction: "outflow",
      type: body.purchaseType, // "stockedBatch" | "dailyFresh" | "midShiftPurchase"
      category: body.category || "Procurement",
      description: (body.description || "") + (targetShift ? " (backdated)" : ""),
      supplierId: body.supplierId || null,
      staffUsername: body.username,
      status: targetShift ? "approved" : (isAdmin ? "approved" : "pending"),
      receiptUrl: receiptUrl,
      paidFromDrawer: expenseScope === "monthly" ? false : (paymentStatus === "paid" && paymentSource === "cash_drawer"),
      paymentSource: paymentSource,
      paymentStatus: paymentStatus,
      shiftId: resolvedShiftId,
      materialId: body.materialId,
      qty: body.qty,
      unitCost: body.unitCost,
      backdated: !!targetShift,
      expenseScope: expenseScope,
      // Bound to the shift this purchase actually belongs to (current
      // active, or the backdated target) via expenseDateForShift_, not
      // recomputed from "now" -- see the matching comment on
      // handleSubmitExpense_. Still looked up from the ACTUAL
      // shift/target (not resolvedShiftId), since this is just "what
      // day did this happen on", independent of expenseScope.
      expenseDate: expenseDateForShift_(targetShift ? targetShift.id : body.shiftId, ts),
    };
    appendObject_("Ledger", entry);

    // A Monthly Consolidated purchase was never tied to resolvedShiftId
    // in the first place, so there's no shift drawer to recalculate --
    // this only runs for a daily_shift-scope backdated purchase.
    if (targetShift && resolvedShiftId) {
      const purchaseRecalcResult = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), targetShift);
      if (purchaseRecalcResult.ok) {
        updateObjectById_("Shifts", targetShift.id, { expectedCash: purchaseRecalcResult.after.expectedCash, discrepancy: purchaseRecalcResult.after.discrepancy });
      }
    }

    if (isAdmin) {
      // The material physically arrives either way — receiving it on
      // credit (unpaid) doesn't change that it's now in stock, only
      // whether cash has left the drawer for it yet.
      appendObject_("Batches", {
        id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null,
        qtyPurchased: body.qty, qtyRemaining: body.qty, unitCost: body.unitCost, purchasedAt: entry.ts,
        source: body.purchaseType === "stockedBatch" ? "stockedBatch" : "dailyFresh", ledgerId: entry.id,
      });
      // "Most Recent Purchase Unit Cost" replaces average-cost logic —
      // every approved purchase becomes the new reference cost.
      updateObjectById_("RawMaterials", body.materialId, { unitCost: Number(body.unitCost), lastPurchaseCost: Number(body.unitCost) });
    }

    logActivity_({
      actorUsername: body.username, actorRole: role, actionType: "EXPENSE_LOGGED", shiftId: entry.shiftId,
      description: (isAdmin ? "Logged & auto-approved" : "Submitted (pending)") + " " + body.purchaseType + ": " + body.qty + " " + body.materialId + " for " + amount.toFixed(2) + " EGP (" + paymentStatus + ")",
      after: { status: entry.status, amount: amount, materialId: body.materialId, qty: body.qty, paymentStatus: paymentStatus },
    });

    return json_({ ok: true, status: entry.status, entry: entry });
  } finally {
    lock.releaseLock();
  }
}

// ---------- Accounts ----------
function accountsRows_() {
  const sheet = getSheet_(ACCOUNTS_SHEET);
  const values = sheet.getDataRange().getValues();
  return { sheet: sheet, rows: values.slice(1) };
}

function login_(username, password) {
  const { rows } = accountsRows_();
  const hash = sha256Hex_(String(password || ""));
  for (const row of rows) {
    if (row[0] === username && row[1] === hash) {
      return { ok: true, username: row[0], role: row[2] };
    }
  }
  return { ok: false };
}

function getAccounts_() {
  const { rows } = accountsRows_();
  return rows.filter((r) => r[0]).map((r) => ({ username: r[0], role: r[2] }));
}

function addAccount_(username, password, role) {
  if (!username || !password || !role) return { ok: false, error: "Missing fields" };
  const { sheet, rows } = accountsRows_();
  if (rows.some((r) => r[0] === username)) return { ok: false, error: "Username already exists" };
  sheet.appendRow([username, sha256Hex_(password), role]);
  return { ok: true };
}

function updateAccount_(originalUsername, patch) {
  const { sheet, rows } = accountsRows_();
  const idx = rows.findIndex((r) => r[0] === originalUsername);
  if (idx === -1) return { ok: false, error: "Account not found" };
  const existing = rows[idx];
  const nextUsername = (patch.username && patch.username.trim()) || existing[0];
  if (nextUsername !== existing[0] && rows.some((r) => r[0] === nextUsername)) {
    return { ok: false, error: "Username already exists" };
  }
  const nextHash = patch.password && patch.password.length > 0 ? sha256Hex_(patch.password) : existing[1];
  const nextRole = patch.role || existing[2];
  const rowIndex = idx + 2;
  sheet.getRange(rowIndex, 1, 1, 3).setValues([[nextUsername, nextHash, nextRole]]);
  return { ok: true };
}

function deleteAccount_(username) {
  const { sheet, rows } = accountsRows_();
  const idx = rows.findIndex((r) => r[0] === username);
  if (idx === -1) return { ok: false, error: "Account not found" };
  sheet.deleteRow(idx + 2);
  return { ok: true };
}

// ---------- App state ----------
function getState_() {
  const sheet = getSheet_(STATE_SHEET);
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (values[i][0] === "app") {
      try {
        // Reassemble any chunk_N rows written by setState_ when the
        // state was too large for one cell — collected by chunk
        // index so they're concatenated in the original order
        // regardless of what row order the sheet happens to have.
        const chunkRows = [];
        for (let j = 1; j < values.length; j++) {
          const m = /^app_chunk_(\d+)$/.exec(values[j][0]);
          if (m) chunkRows.push([Number(m[1]), values[j][1]]);
        }
        chunkRows.sort(function (a, b) { return a[0] - b[0]; });
        const fullJson = values[i][1] + chunkRows.map(function (c) { return c[1]; }).join("");
        const parsed = JSON.parse(fullJson);
        if (!parsed.shifts) parsed.shifts = [];
        if (parsed.activeShiftId === undefined) parsed.activeShiftId = null;
        if (typeof parsed.fraudThresholdPercent !== "number") parsed.fraudThresholdPercent = 2;
        if (typeof parsed.geofenceEnabled !== "boolean") parsed.geofenceEnabled = false;
        if (typeof parsed.cafeLat !== "number") parsed.cafeLat = 0;
        if (typeof parsed.cafeLng !== "number") parsed.cafeLng = 0;
        if (typeof parsed.geofenceRadiusMeters !== "number") parsed.geofenceRadiusMeters = 50;
        if (typeof parsed.businessDayId === "undefined") parsed.businessDayId = null;
        if (typeof parsed.orderCounter !== "number") parsed.orderCounter = 0;
        if (parsed.menu) {
          parsed.menu = parsed.menu.map(function (m) {
            return m.category ? m : Object.assign({}, m, { category: "Extras" });
          });
        }
        if (parsed.rooms) {
          parsed.rooms = parsed.rooms.map(function (r) {
            const withZone = r.zone ? r : Object.assign({}, r, { zone: "room", splitInvoiceNumber: null, transferredFrom: null });
            const withOwnerFlag = typeof withZone.isOwnerTable === "boolean" ? withZone : Object.assign({}, withZone, { isOwnerTable: false });
            const withPauseFields = typeof withOwnerFlag.isPaused === "boolean"
              ? withOwnerFlag
              : Object.assign({}, withOwnerFlag, { isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
            const withTimeAdjustment = typeof withPauseFields.timeAdjustmentSec === "number"
              ? withPauseFields
              : Object.assign({}, withPauseFields, { timeAdjustmentSec: 0 });
            if (typeof withTimeAdjustment.singleRate === "number") return withTimeAdjustment;
            const legacyRate = typeof withTimeAdjustment.hourlyRate === "number" ? withTimeAdjustment.hourlyRate : 0;
            return Object.assign({}, withTimeAdjustment, {
              singleRate: withTimeAdjustment.zone === "room" ? (legacyRate || 5) : 0,
              multiRate: withTimeAdjustment.zone === "room" ? (legacyRate ? legacyRate * 1.6 : 8) : 0,
              rateMode: withTimeAdjustment.status === "active" && withTimeAdjustment.zone === "room" ? "single" : null,
              hourlyRate: withTimeAdjustment.status === "active" ? legacyRate : 0,
            });
          });

          // Hard safety net: collapse any accidental duplicate room ids
          // down to one (keeps the first — an ACTIVE duplicate is kept
          // over an available one of the same id, so a live session is
          // never silently dropped). This alone fixes any pre-existing
          // duplication from an older, less careful version of the
          // top-up logic below, regardless of how it happened.
          const byId = {};
          const deduped = [];
          parsed.rooms.forEach(function (r) {
            const existing = byId[r.id];
            if (!existing) {
              byId[r.id] = r;
              deduped.push(r);
            } else if (existing.status !== "active" && r.status === "active") {
              const idx = deduped.indexOf(existing);
              deduped[idx] = r;
              byId[r.id] = r;
            }
          });
          parsed.rooms = deduped;

          // Top up by EXACT id, not "does any exist" — safe to run on
          // every single read/request with zero risk of duplicating.
          const idSet = {};
          parsed.rooms.forEach(function (r) { idSet[r.id] = true; });
          for (let i = 1; i <= 6; i++) {
            const id = "lounge-" + i;
            if (!idSet[id]) {
              parsed.rooms.push({ id: id, name: "Lounge Table " + i, isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "available", startedAt: null, orders: [], zone: "lounge", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
              idSet[id] = true;
            }
          }
          for (let i = 1; i <= 6; i++) {
            const id = "owner-" + i;
            if (!idSet[id]) {
              parsed.rooms.push({ id: id, name: "Owner Table " + i, isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "available", startedAt: null, orders: [], zone: "lounge", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: true, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
              idSet[id] = true;
            }
          }
          if (!idSet["waste-marketing"]) {
            parsed.rooms.push({ id: "waste-marketing", name: "Wasted / Marketing / هدر وماركتينج", isVip: false, hourlyRate: 0, singleRate: 0, multiRate: 0, rateMode: null, status: "active", startedAt: Date.now(), orders: [], zone: "waste", splitInvoiceNumber: null, transferredFrom: null, isOwnerTable: false, isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0 });
            idSet["waste-marketing"] = true;
          }
        }
        // ---- Migrate away from embedding sessions in this blob ----
        // Sessions grow forever (one per checkout, forever) and this cell
        // hit Google Sheets' 50,000-character single-cell limit, breaking
        // every checkout. Move any still-embedded sessions to their own
        // sheet ONE time (only if that sheet is still empty, so this never
        // re-runs or duplicates), then never store sessions here again —
        // they're attached fresh from the Sessions sheet in
        // withStockView_ instead, same pattern as `stock`.
        if (parsed.sessions && parsed.sessions.length > 0) {
          const sessionsSheet = getSheet_("Sessions");
          if (sessionsSheet.getLastRow() <= 1) {
            parsed.sessions.forEach(function (s) { appendSessionRow_(s); });
          }
        }
        if (parsed.shifts && parsed.shifts.length > 0) {
          const shiftsSheet = getSheet_("Shifts");
          if (shiftsSheet.getLastRow() <= 1) {
            parsed.shifts.forEach(function (sh) { appendObject_("Shifts", sh); });
          }
        }
        delete parsed.sessions;
        delete parsed.shifts;
        delete parsed.stock; // stock is always a computed view now, never persisted
        delete parsed.pendingVoidCountForActiveShift; // also computed, never persisted
        return parsed;
      } catch (e) {
        return defaultAppState_();
      }
    }
  }
  return defaultAppState_();
}

function setState_(state) {
  const toSave = Object.assign({}, state);
  delete toSave.stock; // never persist the computed view
  delete toSave.pendingVoidCountForActiveShift; // also computed, never persisted
  delete toSave.sessions; // sessions live in their own sheet now — see getState_ above
  delete toSave.businessDays; // also computed, never persisted
  const json = JSON.stringify(toSave);

  // A single Sheets cell has a hard 50,000 character ceiling. appState
  // is one big JSON blob, unlike a table's rows -- it can't be
  // per-field-truncated without corrupting it, so instead it's split
  // across as many rows as it needs: "app" holds the first chunk,
  // "app_chunk_1", "app_chunk_2", ... hold the rest, in order.
  // getState_ reassembles them the same way before parsing. This is
  // the one part of state storage this app could never safely lose
  // detail from, so instead of truncating it, it just uses more rows.
  const chunks = [];
  for (let i = 0; i < json.length; i += SHEET_CELL_CHAR_LIMIT) {
    chunks.push(json.slice(i, i + SHEET_CELL_CHAR_LIMIT));
  }
  if (chunks.length === 0) chunks.push("");

  const sheet = getSheet_(STATE_SHEET);
  const values = sheet.getDataRange().getValues();
  // Remove every existing "app" / "app_chunk_N" row first (bottom-up,
  // so earlier row indices don't shift out from under later deletes),
  // then append the fresh set — simpler and safer than trying to
  // update chunk rows in place when the chunk count itself can change
  // from one save to the next as state grows or shrinks.
  for (let i = values.length - 1; i >= 1; i--) {
    if (values[i][0] === "app" || /^app_chunk_\d+$/.test(values[i][0])) {
      sheet.deleteRow(i + 1);
    }
  }
  chunks.forEach(function (chunk, idx) {
    sheet.appendRow([idx === 0 ? "app" : "app_chunk_" + idx, chunk]);
  });
}
