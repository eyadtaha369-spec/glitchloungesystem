// Local offline backend for GLITCH Lounge OS.
//
// This deliberately implements the EXACT same request/response contract
// as the Google Apps Script version (POST {secret, action, ...} -> JSON),
// so the existing frontend needs ZERO changes — only APPS_SCRIPT_URL in
// its .env changes, to point here instead of Google.
//
// STATUS: first working slice. Covers login, state, and the full room /
// order / shift lifecycle (start, add items, adjust qty, notes, pause,
// resume, extend time, checkout, open/close shift). The remaining ~65
// actions (voids, procurement, inventory restocking, reports, business
// day close, staff orders, etc.) are NOT ported yet — calling one of
// those from the UI right now will return a clear "not implemented"
// error instead of failing silently or corrupting data.

const express = require("express");
const cors = require("cors");
const { readObjects_, updateObjectById_, appendObject_, deleteObjectById_, db, KNOWN_TABLES } = require("./db");
const { newId_, logActivity_ } = require("./lib/util");
const { redactForRole_ } = require("./lib/redact");
const { login_, roleForUsername_, requireRole_, getAccounts_, addAccount_, updateAccount_, deleteAccount_ } = require("./lib/auth");
const {
  getState_, setState_, withStockView_,
  readSessions_, appendSessionRow_, readShifts_, readBusinessDays_,
  consumeFifo_, restoreFifo_, writeBatchesBack_,
} = require("./lib/state");
const {
  bizSetRoomRate_, bizRenameRoom_, bizAddOwnerTable_, bizDeleteOwnerTable_, bizStartRoom_, ensureBirthdayItem_, bizAddOrder_, bizSetOrderLineQty_, bizSetOrderLineNote_, bizMarkOrdersPrintedToKitchen_,
  bizExtendRoomTime_, bizSwitchRateMode_, bizReopenSession_, bizPauseRoom_, bizResumeRoom_, bizLogWasteMarketing_, bizEndRoom_, bizEndRoomAsStaffOrder_, bizTransferOrderItem_,
} = require("./lib/rooms");
const { formatDateLabel_, businessDayLabelForTs_, cairoMiddayTimestamp_, bizOpenShift_, bizCloseActiveShift_, bizRecalculateClosedShift_, bizFindOrphanedSessions_, bizAttachOrphanedToShift_ } = require("./lib/shifts");
const { bizComputeShiftFinancials_, bizBuildShiftReconciliation_ } = require("./lib/reconciliation");
const { bizTransferZone_, bizSplitBill_ } = require("./lib/transfer-split");
const { VOID_REASONS, applyVoid_ } = require("./lib/voids");
const { bizRealignStock_, bizStockTrace_, adjustStock_, bizRestockMaterial_, bizSubmitWasteInvoice_, bizRolloverInventory_ } = require("./lib/inventory");
const { resetMenuAndRecipes_ } = require("./lib/menu-reset");
const { bizDeletePurchase_, bizUpdatePurchase_, bizDeleteSupplierInvoice_, bizForceDeleteSupplierInvoice_, bizUpdateSupplierInvoice_, findLinkedBatch, batchIsUntouched } = require("./lib/procurement-edit");
const { bizSubmitPurchaseInvoice_, bizRecordSupplierPayment_, bizDeleteSupplierPayment_, bizClearExpensesLedger_, bizGetSupplierBalances_, bizGetSupplierLedger_, bizResyncSupplierPaymentExpenses_ } = require("./lib/supplier-invoices");
const { bizSubmitStaffOrder_, bizCloseBusinessDay_ } = require("./lib/staff-business");
const { scheduleBackups, BACKUP_DIR } = require("./lib/backup");
const { scheduleCloudSync, getLastSyncStatus } = require("./lib/cloud-sync");

const PORT = process.env.PORT || 4000;
const SHARED_SECRET = process.env.GLITCH_LOCAL_SECRET || "change-me-local-secret";

const app = express();
app.use(cors()); // other registers on the LAN need to reach this
app.use(express.json({ limit: "5mb" }));

// Role of whoever sent the request being handled right now (handlers run
// synchronously, one at a time). Anyone who is not an admin gets sales
// history / revenue aggregates stripped from the response.
let callerRole_ = null;
function json_(obj) {
  return redactForRole_(obj, callerRole_);
}

// The correct business-day label for an expense: whenever it's tied to
// a shift (open or closed), that shift's OWN business day always wins
// -- recomputed fresh from the shift's openedAt via
// businessDayLabelForTs_, rather than re-deriving a label from the
// EXPENSE's own raw timestamp, which is exactly what let morning
// expenses drift onto the wrong calendar date. Deliberately NOT a
// lookup of the shift's stored BusinessDays.label: that label was
// fixed in stone the moment the business day opened, so any shift
// opened before the Cairo-timezone fix (businessDayLabelForTs_ used to
// read the host process's own timezone) is carrying a label computed
// by the OLD, buggy logic -- trusting it here would silently
// reintroduce the exact bug this was meant to fix for every shift that
// predates the fix. Recomputing from openedAt is also what keeps this
// in lockstep with Reports.tsx's own reportDayShiftIds, which buckets
// shifts by openedAt the same way, not by their stored label. Falls
// back to businessDayLabelForTs_(ts) only when there's no shift to
// anchor to at all.
function expenseDateForShift_(shiftId, ts) {
  if (shiftId) {
    const shift = readObjects_("Shifts").find((sh) => sh.id === shiftId);
    if (shift) return businessDayLabelForTs_(shift.openedAt);
  }
  return businessDayLabelForTs_(ts);
}

// Shared by the password-gated exportAllData action (a human explicitly
// requesting a one-time export) and the automated background sync loop
// (no password involved at all, since nothing in that path is a human
// typing anything — it's this same trusted server process reading its
// own database on a timer).
function buildExportSnapshot_() {
  const tables = {};
  KNOWN_TABLES.forEach((t) => { tables[t] = readObjects_(t); });

  const stateRow = db.prepare("SELECT json FROM AppState WHERE id = 1").get();
  const appState = stateRow ? JSON.parse(stateRow.json) : null;

  const accounts = db.prepare("SELECT username, passwordHash, role FROM Accounts").all();

  return { tables, appState, accounts, exportedAt: Date.now() };
}

const handlers = {
  login(body) {
    const result = login_(body.username, body.password);
    if (result.ok) {
      logActivity_({ actorUsername: result.username, actorRole: result.role, actionType: "LOGIN_SUCCESS", description: result.username + " (" + result.role + ") logged in" });
    } else {
      logActivity_({ actorUsername: body.username, actorRole: "unknown", actionType: "LOGIN_FAILED", description: "Failed login attempt for username '" + body.username + "'" });
    }
    return json_(result);
  },

  getState(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return json_({ state: withStockView_(getState_()) });
  },

  startRoom(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    const wasActive = !!(state0.rooms.find((r) => r.id === body.roomId) || {}).status && state0.rooms.find((r) => r.id === body.roomId).status === "active";
    const wantsBirthday = !!body.birthday && !wasActive;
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
      // Birthday: put 1x the decoration on the check through the normal
      // add-order path (same stock deduction, VAT and totals as any item).
      if (room && room.isBirthday && birthdayItem) {
        const batches = readObjects_("Batches");
        const add = bizAddOrder_(getState_(), batches, body.roomId, birthdayItem.id, 1);
        if (add.ok) {
          setState_(add.state);
          writeBatchesBack_(batches, add.touchedBatchIds);
          (add.newBatches || []).forEach((b) => appendObject_("Batches", b));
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
  },

  extendRoomTime(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    const before = state0.rooms.find((r) => r.id === body.roomId);
    const result = bizExtendRoomTime_(state0, body.roomId, body.deltaSec, roleForUsername_(body.username) === "admin");
    if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
    setState_(result.state);
    const after = result.state.rooms.find((r) => r.id === body.roomId);
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ROOM_TIME_EXTENDED",
      location: before ? before.name : body.roomId, shiftId: result.state.activeShiftId,
      description: (before ? before.name : body.roomId) + " time " + ((Number(body.deltaSec) || 0) > 0 ? "extended by +" : "reduced by -") + Math.round(Math.abs(Number(body.deltaSec) || 0) / 60) + " min",
      before: { timeAdjustmentSec: before ? before.timeAdjustmentSec : 0 },
      after: { timeAdjustmentSec: after ? after.timeAdjustmentSec : 0 },
    });
    return json_({ ok: true, state: withStockView_(result.state) });
  },

  switchRateMode(body) {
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
  },

  transferOrderItem(body) {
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
  },

  reopenSession(body) {
    requireRole_(body.username, ["admin"]);
    const session = readSessions_().find((s) => s.id === body.sessionId);
    if (!session) return json_({ ok: false, error: "Check not found." });
    const state0 = getState_();
    const result = bizReopenSession_(state0, session);
    if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
    setState_(result.state);
    deleteObjectById_("Sessions", session.id);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "CHECK_REOPENED",
      location: session.roomName, shiftId: result.state.activeShiftId,
      description: body.username + " reopened check #" + session.orderNumber + " (" + session.roomName + ") for correction",
    });
    return json_({ ok: true, state: withStockView_(result.state) });
  },

  // Admin-only: re-assigns an already-closed order/check to a different
  // shift (and therefore a different business day, since Reports.tsx's
  // Order History / revenue totals are shift-first). Corrects a cashier
  // logging a check under the wrong shift, or reattaches an order that
  // was orphaned. Moves endedAt along with shiftId — one second before
  // the TARGET shift's close time if it's already closed (same
  // convention Backdated Expenses uses), so the order sorts correctly
  // within that shift and lands under the right calendar day everywhere
  // that reads endedAt. If either the source or target shift is already
  // closed, its stored expectedCash/discrepancy is immediately
  // recalculated so cash reconciliation numbers never go stale.
  moveSessionToShift(body) {
    requireRole_(body.username, ["admin"]);
    if (!body.sessionId) return { ok: false, error: "No order selected." };
    if (!body.targetShiftId) return { ok: false, error: "Select a target shift." };
    const session = readSessions_().find((s) => s.id === body.sessionId);
    if (!session) return { ok: false, error: "Order not found." };
    const shifts = readObjects_("Shifts");
    const targetShift = shifts.find((sh) => sh.id === body.targetShiftId);
    if (!targetShift) return { ok: false, error: "Target shift not found." };
    if (targetShift.id === session.shiftId) return { ok: false, error: "This order is already on that shift." };
    const sourceShift = session.shiftId ? shifts.find((sh) => sh.id === session.shiftId) || null : null;

    const newEndedAt = targetShift.closedAt ? targetShift.closedAt - 1000 : Date.now();
    const before = { shiftId: session.shiftId, endedAt: session.endedAt };
    updateObjectById_("Sessions", session.id, { shiftId: targetShift.id, endedAt: newEndedAt });

    // Re-read AFTER the move so cashSales for each shift's recalculation
    // correctly reflects the order's new home (excluded from source,
    // included in target).
    const freshSessions = readSessions_();
    const freshLedger = readObjects_("Ledger");
    let sourceRecalculated = null;
    let targetRecalculated = null;
    if (sourceShift && sourceShift.closedAt) {
      const r = bizRecalculateClosedShift_(freshSessions, freshLedger, sourceShift);
      if (r.ok) {
        updateObjectById_("Shifts", sourceShift.id, { expectedCash: r.after.expectedCash, discrepancy: r.after.discrepancy });
        sourceRecalculated = r.after;
      }
    }
    if (targetShift.closedAt) {
      const r2 = bizRecalculateClosedShift_(freshSessions, freshLedger, targetShift);
      if (r2.ok) {
        updateObjectById_("Shifts", targetShift.id, { expectedCash: r2.after.expectedCash, discrepancy: r2.after.discrepancy });
        targetRecalculated = r2.after;
      }
    }

    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "ORDER_MOVED_SHIFT", shiftId: targetShift.id,
      description: "Admin " + body.username + " moved Order " + session.id + " (" + session.roomName + ", " + Number(session.total).toFixed(2) + " EGP) from Shift " +
        (sourceShift ? "#" + sourceShift.id : "(none)") + " to Shift #" + targetShift.id + " on " + formatDateLabel_(newEndedAt),
      before, after: { shiftId: targetShift.id, endedAt: newEndedAt },
    });
    return {
      ok: true,
      session: Object.assign({}, session, { shiftId: targetShift.id, endedAt: newEndedAt }),
      sourceRecalculated, targetRecalculated,
      state: withStockView_(getState_()),
    };
  },

  pauseRoom(body) {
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
  },

  resumeRoom(body) {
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
  },

  endRoom(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const batches = readObjects_("Batches");
    const roomBefore = getState_().rooms.find((r) => r.id === body.roomId);
    const result = bizEndRoom_(getState_(), batches, body.roomId, body.splitBill, body.paymentMethod, body.cashAmount, body.secondaryAmount, body.frozenAt, {
      timeDiscountType: body.timeDiscountType, timeDiscountValue: body.timeDiscountValue,
      ordersDiscountType: body.ordersDiscountType, ordersDiscountValue: body.ordersDiscountValue,
    }, body.timeSplitOverride);
    if (result.error) return json_({ session: null, error: result.error, state: withStockView_(result.state) });
    if (result.session) {
      setState_(result.state);
      appendSessionRow_(result.session);
      result.touchedBatchIds.forEach((id) => {
        const b = batches.find((x) => x.id === id);
        if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
      });
      appendObject_("Ledger", {
        id: newId_("ledg"), ts: result.session.endedAt, amount: result.session.total, direction: "inflow",
        type: "sale", category: "Room Sale", description: result.session.roomName + " checkout",
        supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
        paidFromDrawer: result.session.cashAmount > 0, shiftId: result.session.shiftId,
        materialId: null, qty: null, unitCost: null, paymentSource: null,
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
        description: result.session.roomName + " checked out — " + result.session.total.toFixed(2) + " EGP (" + result.session.paymentMethod + ")",
        before: { orders: result.session.orders },
        after: { total: result.session.total, cogs: result.session.cogs, cashAmount: result.session.cashAmount, visaAmount: result.session.visaAmount, instapayAmount: result.session.instapayAmount },
      });
    }
    return json_({ session: result.session, state: withStockView_(result.state) });
  },

  // Closes an active room/table as a Staff Order instead of a paid
  // checkout — logs through the exact same StaffOrders/Ledger
  // mechanism the existing standalone staff-order flow already uses,
  // so it shows up in the same admin-only history with the same
  // revenue exclusion, rather than a second, separate bookkeeping
  // path. See bizEndRoomAsStaffOrder_ for why no Session gets created.
  endRoomAsStaffOrder(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const result = bizEndRoomAsStaffOrder_(getState_(), body.roomId, body.staffName, body.frozenAt);
    if (!result.ok) return json_({ ok: false, error: result.error, state: withStockView_(result.state) });
    setState_(result.state);
    result.staffOrder.processedBy = body.username;
    appendObject_("StaffOrders", {
      id: result.staffOrder.id, ts: result.staffOrder.ts, staffName: result.staffOrder.staffName,
      items: JSON.stringify(result.staffOrder.items), totalAmount: result.staffOrder.totalAmount,
      cogs: result.staffOrder.cogs, processedBy: body.username, shiftId: result.staffOrder.shiftId,
    });
    appendObject_("Ledger", {
      id: newId_("ledg"), ts: result.staffOrder.ts, amount: result.staffOrder.totalAmount, direction: "outflow",
      type: "manualAdjustment", category: "Staff Consumption Expense",
      description: result.staffOrder.staffName + " — " + result.staffOrder.items.length + " item(s) (from room checkout)",
      supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
      paidFromDrawer: false, shiftId: result.staffOrder.shiftId, materialId: null, qty: null, unitCost: null, paymentSource: null,
    });
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STAFF_ORDER_LOGGED",
      shiftId: result.staffOrder.shiftId,
      description: "Room closed as staff order for " + result.staffOrder.staffName + " — " + result.staffOrder.totalAmount.toFixed(2) + " EGP (excluded from revenue)",
    });
    return json_({ ok: true, staffOrder: result.staffOrder, state: withStockView_(result.state) });
  },

  addOrder(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const batches = readObjects_("Batches");
    const stateBefore = getState_();
    const roomBefore = stateBefore.rooms.find((r) => r.id === body.roomId);
    const modKey = (body.modifiers || []).slice().sort().join("\u0001");
    const qtyBefore = roomBefore ? (roomBefore.orders.find((o) => o.menuItemId === body.menuItemId && (o.modifiers || []).slice().sort().join("\u0001") === modKey) || {}).qty || 0 : 0;
    const result = bizAddOrder_(stateBefore, batches, body.roomId, body.menuItemId, body.qty, body.modifiers);
    if (result.ok) {
      setState_(result.state);
      writeBatchesBack_(batches, result.touchedBatchIds);
      (result.newBatches || []).forEach((b) => appendObject_("Batches", b));
      const roomAfter = result.state.rooms.find((r) => r.id === body.roomId);
      const lineAfter = roomAfter ? roomAfter.orders.find((o) => o.menuItemId === body.menuItemId && (o.modifiers || []).slice().sort().join("\u0001") === modKey) : null;
      logActivity_({
        actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_ADDED",
        location: roomAfter ? roomAfter.name : body.roomId, shiftId: result.state.activeShiftId,
        description: "Added " + body.qty + "x " + (lineAfter ? lineAfter.name : body.menuItemId) + (body.modifiers && body.modifiers.length ? " (" + body.modifiers.join(", ") + ")" : "") + " to " + (roomAfter ? roomAfter.name : body.roomId),
        before: { qty: qtyBefore }, after: { qty: lineAfter ? lineAfter.qty : null },
      });
    }
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
  },

  setOrderLineQty(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const batches = readObjects_("Batches");
    const stateBefore = getState_();
    const roomBefore = stateBefore.rooms.find((r) => r.id === body.roomId);
    const lineBefore = roomBefore ? roomBefore.orders.find((o) => o.menuItemId === body.menuItemId) : null;
    const result = bizSetOrderLineQty_(stateBefore, batches, body.roomId, body.menuItemId, body.qty);
    if (result.ok) {
      setState_(result.state);
      writeBatchesBack_(batches, result.touchedBatchIds);
      (result.newBatches || []).forEach((b) => appendObject_("Batches", b));
      logActivity_({
        actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ITEM_QTY_CHANGED",
        location: roomBefore ? roomBefore.name : body.roomId, shiftId: result.state.activeShiftId,
        description: (lineBefore ? lineBefore.name : body.menuItemId) + " qty changed to " + body.qty + " on " + (roomBefore ? roomBefore.name : body.roomId),
        before: { qty: lineBefore ? lineBefore.qty : null }, after: { qty: body.qty },
      });
    }
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
  },

  setOrderLineNote(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const stateBefore = getState_();
    const result = bizSetOrderLineNote_(stateBefore, body.roomId, body.menuItemId, body.notes);
    if (result.ok) setState_(result.state);
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
  },

  markOrdersPrintedToKitchen(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const stateBefore = getState_();
    const result = bizMarkOrdersPrintedToKitchen_(stateBefore, body.roomId, body.menuItemIds);
    if (result.ok) setState_(result.state);
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state) });
  },

  openShift(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    // Geofencing is intentionally NOT ported for the local install — it
    // exists to verify a cashier is physically at a specific venue over
    // the public internet; on a local network you already control, it
    // doesn't add anything. Leave geofenceEnabled off in local state.
    // Business-day grouping (8 AM -> 8 AM cycle): a shift opened after the
    // current business day's cycle has ended starts a NEW business day;
    // the old one is closed and totalled automatically. Shifts opened within
    // the same cycle (any number of cashier handovers) share one day.
    if (state0.businessDayId && !state0.activeShiftId) {
      const bd = readBusinessDays_().find((b) => b.id === state0.businessDayId);
      if (bd && businessDayLabelForTs_(bd.openedAt) !== businessDayLabelForTs_(Date.now())) {
        const rolled = bizCloseBusinessDay_(state0, readSessions_(), readShifts_(), readObjects_("Ledger"), "auto (8 AM rollover)");
        if (rolled.ok) {
          updateObjectById_("BusinessDays", rolled.businessDayId, rolled.updates);
          state0.businessDayId = null;
          logActivity_({ actorUsername: body.username, actorRole: role, actionType: "BUSINESS_DAY_CLOSED", description: "Business day auto-closed at the 8 AM cycle — " + rolled.totalRevenue.toFixed(2) + " EGP revenue across " + rolled.shiftCount + " shift(s)" });
        }
      }
    }
    const result = bizOpenShift_(state0, body.username, body.openingBalance, body.lat, body.lng);
    let orphaned = null;
    if (result.ok) {
      setState_(result.state);
      logActivity_({
        actorUsername: body.username, actorRole: role, actionType: "START_SHIFT", shiftId: result.state.activeShiftId,
        description: body.username + " started a shift (opening " + (body.openingBalance || 0).toFixed(2) + " EGP)",
        after: { openingBalance: body.openingBalance },
      });
      // Detect (never auto-attach) any sessions/expenses left with no
      // shift at all — can only happen if a checkout or expense was
      // submitted while no shift was open (an admin bypassing the
      // cashier Gatekeeper). The frontend prompts for explicit
      // confirmation before this money actually gets reassigned to
      // the new shift.
      const found = bizFindOrphanedSessions_(readSessions_(), readObjects_("Ledger"));
      if (found.count > 0) {
        orphaned = { count: found.count, sessionsCount: found.orphanedSessions.length, expensesCount: found.orphanedExpenses.length, total: found.sessionsTotal + found.expensesTotal };
      }
    }
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state), orphaned });
  },

  // Admin-only: reassigning revenue/expenses between shifts affects
  // cash-drawer reconciliation, so this is deliberately never
  // triggered without an explicit, confirmed action — never
  // automatic, regardless of how it was surfaced (the post-open
  // prompt or the manual Reconcile button, both funnel through here).
  // Admin+cashier, not admin-only: the Gatekeeper (the mandatory,
  // cashier-only shift-open screen) surfaces this exact same prompt,
  // and a cashier needs to be able to confirm it there. This only
  // ever attaches pre-existing, already-completed transactions to the
  // confirming user's own just-opened shift — it can't be used to
  // move money anywhere else or affect anyone else's numbers.
  attachOrphanedToShift(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    if (!state0.activeShiftId) return json_({ ok: false, error: "No active shift to attach these to." });
    const found = bizAttachOrphanedToShift_(readSessions_(), readObjects_("Ledger"), state0.activeShiftId);
    if (found.count > 0) {
      logActivity_({
        actorUsername: body.username, actorRole: role, actionType: "ORPHANED_ORDERS_RECONCILED", shiftId: state0.activeShiftId,
        description: body.username + " attached " + found.orphanedSessions.length + " unassigned check(s) and " + found.orphanedExpenses.length + " unassigned expense(s) (" + (found.sessionsTotal + found.expensesTotal).toFixed(2) + " EGP) to the current shift",
        after: { sessionIds: found.orphanedSessions.map((s) => s.id), expenseIds: found.orphanedExpenses.map((l) => l.id), total: found.sessionsTotal + found.expensesTotal },
      });
    }
    return json_({ ok: true, count: found.count, total: found.sessionsTotal + found.expensesTotal, state: withStockView_(getState_()) });
  },

  endShift(body) {
    // Admins and cashiers can both end the currently open shift (owner decision:
    // the cashier working the shift closes it, even if an admin opened it).
    const role = requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    if (!state0.activeShiftId) {
      return { ok: false, error: "There is no open shift to end.", state: withStockView_(state0) };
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
        after: closed ? { expectedCash: closed.expectedCash, closingActualCash: closed.closingActualCash, discrepancy: closed.discrepancy } : null,
      });
    }
    // Z-report for THIS shift only (its own orders, cash/card totals and
    // drawer variance). Returned alongside the (redacted) state so the
    // closing cashier gets their own report without any access to other
    // shifts' history.
    let zReport = null;
    if (result.ok && result.closedShift) {
      const closedRow = readShifts_().find((sh) => sh.id === shiftIdBefore);
      zReport = {
        shift: closedRow,
        sessions: readSessions_().filter((s) => s.shiftId === shiftIdBefore),
        ledger: readObjects_("Ledger").filter((l) => l.shiftId === shiftIdBefore),
      };
    }
    return json_({ ok: result.ok, error: result.error || null, state: withStockView_(result.state), zReport });
  },

  // Computes fresh server-side (authoritative — never trusts a
  // client-supplied number for what gets permanently saved) and
  // appends a new snapshot; never overwrites a prior one, since the
  // history itself is the point.
  saveDailyReconciliation(body) {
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
    return json_({ ok: true, record });
  },

  getDailyReconciliationHistory(body) {
    requireRole_(body.username, ["admin"]);
    return json_({ ok: true, records: readObjects_("DailyReconciliations").sort((a, b) => b.recordedAt - a.recordedAt) });
  },

  // Manual correction tool for an already-closed shift, admin-only —
  // exists specifically for cases like the settleExpense shiftId bug,
  // where underlying data was wrong when the shift originally closed
  // and got fixed afterward, leaving the shift's stored numbers stale.
  // Requires the exact confirmation phrase, same pattern as the other
  // admin-password-gated destructive tools in this app, since this
  // rewrites a permanent financial record.
  recalculateClosedShift(body) {
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "RECALCULATE") return { ok: false, error: "Type RECALCULATE exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was changed." };
    const shifts = readObjects_("Shifts");
    const shift = shifts.find((sh) => sh.id === body.shiftId);
    const result = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), shift);
    if (!result.ok) return result;
    updateObjectById_("Shifts", body.shiftId, { expectedCash: result.after.expectedCash, discrepancy: result.after.discrepancy });
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "SHIFT_RECALCULATED", shiftId: body.shiftId,
      description: body.username + " recalculated closed shift " + body.shiftId +
        " — expected cash " + result.before.expectedCash.toFixed(2) + " → " + result.after.expectedCash.toFixed(2) + " EGP" +
        ", discrepancy " + result.before.discrepancy.toFixed(2) + " → " + result.after.discrepancy.toFixed(2) + " EGP",
      before: result.before, after: result.after,
    });
    return { ok: true, state: withStockView_(getState_()) };
  },

  // Admin-only correction of a CLOSED shift's counted cash (e.g. a typing
  // mistake at closing). Never silent: needs the admin password, a typed
  // confirmation, a written reason and the shift's expected cash (so the
  // wrong shift can't be hit by accident). The original counted value and
  // the old/new discrepancy are written to the activity log.
  correctShiftCash(body) {
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "CORRECT") return { ok: false, error: "Type CORRECT exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was changed." };
    const reason = String(body.reason || "").trim();
    if (reason.length < 5) return { ok: false, error: "A written reason is required for the audit log." };
    const newCash = Number(body.newClosingActualCash);
    if (!Number.isFinite(newCash) || newCash < 0) return { ok: false, error: "newClosingActualCash must be a number ≥ 0." };
    const shift = readObjects_("Shifts").find((sh) => sh.id === body.shiftId);
    if (!shift) return { ok: false, error: "Shift not found." };
    if (!shift.closedAt) return { ok: false, error: "That shift is still open — only closed shifts can be corrected." };
    if (Math.abs(Number(shift.expectedCash) - Number(body.expectedCashCheck)) > 0.01) {
      return { ok: false, error: "Expected cash on this shift is " + Number(shift.expectedCash).toFixed(2) + ", not " + body.expectedCashCheck + " — wrong shift? Nothing was changed." };
    }
    if (Math.abs(Number(shift.closingActualCash) - Number(body.oldClosingActualCash)) > 0.01) {
      return { ok: false, error: "Recorded counted cash is " + Number(shift.closingActualCash).toFixed(2) + ", not " + body.oldClosingActualCash + " — already corrected? Nothing was changed." };
    }
    const before = { closingActualCash: shift.closingActualCash, expectedCash: shift.expectedCash, discrepancy: shift.discrepancy };
    const after = { closingActualCash: newCash, expectedCash: shift.expectedCash, discrepancy: Math.round((newCash - Number(shift.expectedCash)) * 100) / 100 };
    updateObjectById_("Shifts", shift.id, { closingActualCash: after.closingActualCash, discrepancy: after.discrepancy });
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "SHIFT_CASH_CORRECTED", shiftId: shift.id,
      description: body.username + " corrected counted cash of " + shift.cashierUsername + "'s closed shift " + shift.id +
        " from " + before.closingActualCash.toFixed(2) + " to " + newCash.toFixed(2) + " EGP (discrepancy " +
        Number(before.discrepancy).toFixed(2) + " → " + after.discrepancy.toFixed(2) + " EGP). Reason: " + reason,
      before, after,
    });
    return { ok: true, before, after, state: withStockView_(getState_()) };
  },
};

// ---- Local receipt storage (replaces Google Drive upload) ----
const fs = require("fs");
const path = require("path");
const UPLOADS_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);
function saveReceiptLocally_(base64, filename) {
  const filePath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(filePath, Buffer.from(base64, "base64"));
  return "/uploads/" + filename;
}
app.use("/uploads", express.static(UPLOADS_DIR));

Object.assign(handlers, {
  // ---- Room extras ----
  setRoomRate(body) {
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
    return { state: withStockView_(state) };
  },

  renameRoom(body) {
    requireRole_(body.username, ["admin"]);
    const state0 = getState_();
    const before = state0.rooms.find((r) => r.id === body.roomId);
    const result = bizRenameRoom_(state0, body.roomId, body.name);
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(state0) };
    setState_(result.state);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "ROOM_RATE_CHANGED",
      location: before ? before.name : body.roomId,
      description: "Renamed '" + (before ? before.name : body.roomId) + "' to '" + body.name + "'",
      before: before ? { name: before.name } : null, after: { name: body.name },
    });
    return { ok: true, state: withStockView_(result.state) };
  },
  // Stores the photo directly as a data: URI on the room object,
  // rather than uploading it anywhere -- the frontend has already
  // resized it to a small square thumbnail before this is ever
  // called, so this stays well under any reasonable size. A data:
  // URI always renders correctly in an <img> tag with zero external
  // hosting or sharing/permissions involved, unlike a Google Drive
  // share link, which turned out to be unreliable for direct <img>
  // embedding regardless of which URL format was used to construct
  // it.
  setRoomAvatar(body) {
    requireRole_(body.username, ["admin"]);
    if (!body.avatarDataUrl || !body.avatarDataUrl.startsWith("data:image/")) return { ok: false, error: "No valid photo provided." };
    if (body.avatarDataUrl.length > 45000) return { ok: false, error: "Photo is too large after processing — please try a different photo." };
    const state0 = getState_();
    const room = state0.rooms.find((r) => r.id === body.roomId);
    if (!room) return { ok: false, error: "Room not found." };
    room.avatarUrl = body.avatarDataUrl;
    setState_(state0);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "ROOM_AVATAR_UPDATED",
      location: room.name, description: body.username + " updated the profile photo for " + room.name,
    });
    return { ok: true, state: withStockView_(state0) };
  },

  addOwnerTable(body) {
    requireRole_(body.username, ["admin"]);
    const state0 = getState_();
    const result = bizAddOwnerTable_(state0, body.name);
    setState_(result.state);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "ROOM_ADDED",
      location: result.room.name, description: body.username + " added a new owner table: " + result.room.name,
      before: null, after: { id: result.room.id, name: result.room.name },
    });
    return { ok: true, state: withStockView_(result.state), room: result.room };
  },
  deleteOwnerTable(body) {
    requireRole_(body.username, ["admin"]);
    const state0 = getState_();
    const result = bizDeleteOwnerTable_(state0, body.roomId);
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(state0) };
    setState_(result.state);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "ROOM_DELETED",
      location: result.room.name, description: body.username + " removed owner table: " + result.room.name,
      before: { id: result.room.id, name: result.room.name }, after: null,
    });
    return { ok: true, state: withStockView_(result.state) };
  },

  // Admin-only -- matches the Wasted/Marketing table itself being
  // hidden from cashiers in the UI (Rooms.tsx). touchedBatchIds is
  // always empty now (see bizLogWasteMarketing_'s own comment: cogs is
  // read from room.cogsAccrued, not re-consumed), so there's nothing
  // left for this handler to write back to Batches.
  logWasteMarketing(body) {
    requireRole_(body.username, ["admin"]);
    const batches = readObjects_("Batches");
    const result = bizLogWasteMarketing_(getState_(), batches, body.roomId, body.reason, body.note);
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(result.state) };
    setState_(result.state);
    // Always record — even at zero calculated cost. See the matching
    // comment in Code.gs for why: the audit record itself (what/who/
    // when/why) is the point, not just tracking non-zero cost.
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
      description: result.items.map((i) => i.qty + "x " + i.name).join(", ") + " — " + result.reasonLabel + " — " + result.cogs.toFixed(2) + " EGP ingredient cost",
      after: { items: result.items, cogs: result.cogs, retailValue: result.retailValue, reason: result.reason, note: result.note },
    });
    return { ok: true, state: withStockView_(result.state) };
  },

  // ---- Transfer / Split ----
  transferZone(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const result = bizTransferZone_(getState_(), body.sourceId, body.targetId, body.rateMode);
    if (result.ok) {
      setState_(result.state);
      logActivity_({
        actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SESSION_TRANSFERRED",
        location: result.roomName + " -> " + result.tableName, shiftId: result.state.activeShiftId,
        description: result.roomName + " transferred to " + result.tableName,
      });
    }
    return { ok: result.ok, error: result.error || null, state: withStockView_(result.state) };
  },

  splitBill(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const batches = readObjects_("Batches");
    const result = bizSplitBill_(getState_(), batches, body.roomId, body.mode, body.items, body.customAmount, body.paymentMethod, body.cashAmount, body.secondaryAmount, {
      discountType: body.discountType, discountValue: body.discountValue,
    });
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(result.state) };
    setState_(result.state);
    result.touchedBatchIds.forEach((id) => {
      const b = batches.find((x) => x.id === id);
      if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
    });
    appendSessionRow_(result.splitSession);
    appendObject_("Ledger", {
      id: newId_("ledg"), ts: result.splitSession.endedAt, amount: result.splitSession.total, direction: "inflow",
      type: "sale", category: "Split Payment", description: result.splitSession.roomName + " split payment",
      supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
      paidFromDrawer: result.splitSession.cashAmount > 0, shiftId: result.splitSession.shiftId,
      materialId: null, qty: null, unitCost: null, paymentSource: null,
    });
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SESSION_SPLIT",
      location: result.splitSession.roomName, shiftId: result.splitSession.shiftId,
      description: "Split payment of " + result.splitSession.total.toFixed(2) + " EGP (" + body.mode + ", " + body.paymentMethod + ")",
    });
    return { ok: true, session: result.splitSession, state: withStockView_(result.state) };
  },

  // ---- Menu management ----
  addMenuItem(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    state.menu = state.menu.concat([body.item]);
    setState_(state);
    return { state: withStockView_(state) };
  },
  updateMenuItem(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    const before = state.menu.find((x) => x.id === body.id);
    state.menu = state.menu.map((x) => (x.id === body.id ? Object.assign({}, x, body.patch) : x));
    setState_(state);
    return { state: withStockView_(state) };
  },
  deleteMenuItem(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    state.menu = state.menu.filter((x) => x.id !== body.id);
    setState_(state);
    return { state: withStockView_(state) };
  },

  // ---- Inventory ----
  getRawMaterials(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("RawMaterials") };
  },
  addRawMaterial(body) {
    requireRole_(body.username, ["admin"]);
    const openingStock = parseFloat(body.openingStock) || 0;
    const item = {
      id: newId_("mat"), name: body.name, unit: body.unit, minStockAlert: parseFloat(body.minStockAlert) || 0, unitCost: parseFloat(body.unitCost) || 0, openingStock,
      category: body.category || "", storageLocation: body.storageLocation || "", lastPurchaseCost: parseFloat(body.unitCost) || 0,
    };
    appendObject_("RawMaterials", item);
    // Opening Stock is a permanent historical fact, but it also needs to
    // be REAL, trackable inventory — not just a number sitting separate
    // from the actual FIFO batches everything else reads from. One
    // initial batch backs it, tagged distinctly so it's identifiable in
    // history.
    if (openingStock > 0) {
      appendObject_("Batches", {
        id: newId_("batch"), materialId: item.id, supplierId: null,
        qtyPurchased: openingStock, qtyRemaining: openingStock, unitCost: item.unitCost,
        purchasedAt: Date.now(), source: "openingStock",
      });
    }
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT", description: "Added raw material '" + body.name + "'" + (openingStock > 0 ? " with opening stock of " + openingStock + " " + body.unit : ""), after: item });
    return { ok: true, item, state: withStockView_(getState_()) };
  },
  bulkAddRawMaterials(body) {
    requireRole_(body.username, ["admin"]);
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const existing = readObjects_("RawMaterials");
    const existingNames = new Set(existing.map((m) => m.name.trim().toLowerCase()));
    const now = Date.now();
    let added = 0;
    const skipped = [];

    rows.forEach((r) => {
      const name = (r.name || "").trim();
      if (!name) return;
      if (existingNames.has(name.toLowerCase())) { skipped.push(name); return; }
      const openingStock = parseFloat(r.openingStock) || 0;
      const unitCost = parseFloat(r.unitCost) || 0;
      const item = {
        id: newId_("mat"), name, unit: (r.unit || "").trim(), minStockAlert: parseFloat(r.minStockAlert) || 0,
        unitCost, openingStock, category: (r.category || "").trim(), storageLocation: "", lastPurchaseCost: unitCost,
      };
      appendObject_("RawMaterials", item);
      if (openingStock > 0) {
        appendObject_("Batches", {
          id: newId_("batch"), materialId: item.id, supplierId: null,
          qtyPurchased: openingStock, qtyRemaining: openingStock, unitCost,
          purchasedAt: now, source: "openingStock",
        });
      }
      existingNames.add(name.toLowerCase());
      added++;
    });

    if (added > 0) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT",
        description: body.username + " bulk-imported " + added + " raw material(s)" + (skipped.length > 0 ? " (" + skipped.length + " skipped as duplicates)" : ""),
      });
    }
    return { ok: true, added, skipped, state: withStockView_(getState_()) };
  },
  updateRawMaterial(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("RawMaterials").find((m) => m.id === body.id);
    const patch = Object.assign({}, body.patch);
    // Normalize numeric fields at write time — strips trailing text like
    // "10kg" down to 10 via parseFloat, rather than storing a bad string
    // (or silently becoming 0 via Number()) that would need a read-time
    // safety net to compensate for later.
    ["minStockAlert", "unitCost", "lastPurchaseCost"].forEach((field) => {
      if (patch[field] !== undefined) {
        const n = parseFloat(patch[field]);
        if (!isNaN(n)) patch[field] = n;
      }
    });

    // Opening Stock is now editable, but it's not just a label — it's
    // tied to real batches, and Purchases/In is DERIVED as
    // (initialStock - openingStock). Changing the number alone without
    // touching actual stock would silently break "System Balance =
    // Opening + Purchases - Out". So: apply the delta as a REAL stock
    // change (new batch if increasing, FIFO consumption if decreasing)
    // — same mechanism as a manual stock correction — so the physical
    // count and the ledger math move together, consistently.
    if (before && patch.openingStock !== undefined && patch.openingStock !== null && patch.openingStock !== "") {
      const newOpening = parseFloat(patch.openingStock);
      if (!isNaN(newOpening) && newOpening !== Number(before.openingStock || 0)) {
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
          const remaining = batches.filter((b) => b.materialId === body.id).reduce((a, b) => a + Number(b.qtyRemaining), 0);
          if (Math.abs(delta) > remaining + 1e-9) {
            return { ok: false, error: `Can't lower Opening Balance by that much — only ${remaining} ${before.unit} of actual stock exists to remove.` };
          }
          const res = consumeFifo_(batches, body.id, Math.abs(delta));
          writeBatchesBack_(batches, res.touched);
        }
      }
      patch.openingStock = newOpening;
      }
    }

    const ok = updateObjectById_("RawMaterials", body.id, patch);
    if (ok) logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT", description: "Edited raw material '" + (before ? before.name : body.id) + "'", before, after: Object.assign({}, before, patch) });
    return { ok, state: withStockView_(getState_()) };
  },
  deleteRawMaterial(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("RawMaterials").find((m) => m.id === body.id);
    const ok = deleteObjectById_("RawMaterials", body.id);
    if (ok) logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "RAW_MATERIAL_COST_CONTEXT", description: "Deleted raw material '" + (before ? before.name : body.id) + "'", before });
    return { ok };
  },
  adjustStock(body) {
    requireRole_(body.username, ["admin"]);
    const material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
    if (!material) return { ok: false, error: "Material not found" };
    const delta = Number(body.deltaQty) || 0;
    if (delta === 0) return { ok: false, error: "Enter a non-zero adjustment" };
    const result = adjustStock_(body.materialId, delta, body.reason, body.note, body.username);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "STOCK_ADJUSTED",
      description: (delta > 0 ? "+" : "") + delta + " " + material.unit + " of " + material.name + " (" + body.reason + (body.note ? ": " + body.note : "") + ")",
      before: { remaining: result.before }, after: { remaining: result.after, reason: body.reason, note: body.note || "" },
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
  restockMaterial(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const result = bizRestockMaterial_(body.materialId, Number(body.qtyAdded), typeof body.unitCost === "number" ? body.unitCost : undefined, body.username);
    if (!result.ok) return { ok: false, error: result.error };
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STOCK_RESTOCKED",
      description: "Restocked " + result.materialName + ": +" + result.qtyAdded + " = " + result.newTotal + " total @ " + result.unitCost + " EGP/unit",
      after: { qtyAdded: result.qtyAdded, carryover: result.carryover, newTotal: result.newTotal, unitCost: result.unitCost },
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
  // Admin-only bulk physical-count override ("Stock Re-alignment").
  realignStock(body) {
    requireRole_(body.username, ["admin"]);
    const result = bizRealignStock_(body.counts, body.username);
    if (!result.ok) return { ok: false, error: result.error };
    result.results.forEach((r) => {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "INVENTORY_AUDIT_ADJUSTMENT",
        description: r.materialName + ": physical count " + r.actualStock + " " + r.unit + " (system showed " + r.expectedStock + ") — "
          + (r.variance < 0 ? "DEFICIT of " + Math.abs(r.variance) : r.variance > 0 ? "SURPLUS of " + r.variance : "no variance") + " " + r.unit
          + (body.note ? " — " + body.note : "") + " [new baseline]",
        before: { systemRemaining: r.expectedStock },
        after: Object.assign({}, r, { reason: "auditBaseline", note: body.note || null }),
      });
    });
    return { ok: true, adjusted: result.results.length, state: withStockView_(getState_()) };
  },
  getStockTrace(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return bizStockTrace_(body.materialId);
  },
  getRestockLog(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("RestockLog").sort((a, b) => b.ts - a.ts) };
  },
  submitWasteInvoice(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state = getState_();
    const result = bizSubmitWasteInvoice_(body.materialId, body.wastedQty, body.reason, body.note, body.username, state.activeShiftId);
    if (!result.ok) return { ok: false, error: result.error };
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STOCK_ADJUSTED",
      shiftId: result.invoice.shiftId,
      description: `Waste Invoice #${String(result.invoice.invoiceNumber).padStart(3, "0")}: ${result.invoice.wastedQty} ${result.invoice.unit} ${result.invoice.materialName} — ${result.invoice.reasonLabel} — ${result.invoice.totalCost.toFixed(2)} EGP`,
      after: { invoiceNumber: result.invoice.invoiceNumber, materialId: result.invoice.materialId, wastedQty: result.invoice.wastedQty, reason: result.invoice.reason, totalCost: result.invoice.totalCost },
    });
    return { ok: true, invoice: result.invoice, state: withStockView_(getState_()) };
  },
  getWasteInvoices(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("WasteInvoices").sort((a, b) => b.ts - a.ts) };
  },
  rolloverInventory(body) {
    requireRole_(body.username, ["admin"]);
    const result = bizRolloverInventory_(body.username);
    if (!result.ok) return { ok: false, error: result.error };
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " ran the Monthly Rollover (اعتماد كبداية شهر جديد) for " + result.month + " — archived a snapshot and set Opening Stock to the current count for all " + result.count + " material(s), resetting this period's Purchases/Out counters to zero.",
    });
    return { ok: true, count: result.count, month: result.month, state: withStockView_(getState_()) };
  },
  resetMenuAndRecipes(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — reset cancelled. Nothing was changed." };
    const result = resetMenuAndRecipes_(readObjects_, appendObject_, updateObjectById_, newId_, getState_, setState_, withStockView_, body.username);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " rebuilt the entire menu from source — " + result.materialsCreated + " new material(s) created, " + result.itemsCreated + " menu item(s) rebuilt with recipes.",
    });
    return { ok: true, materialsCreated: result.materialsCreated, itemsCreated: result.itemsCreated, unresolved: result.unresolved, state: result.state };
  },
  submitPurchaseInvoice(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const deps = { readObjects_, appendObject_, updateObjectById_, newId_ };
    const result = bizSubmitPurchaseInvoice_(deps, body);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED", shiftId: body.shiftId || null,
      description: body.username + " logged a supplier invoice: " + result.itemCount + " item(s) for " + result.totalAmount.toFixed(2) + " EGP (" + result.paymentType + ")",
    });
    return { ok: true, invoiceId: result.invoiceId, totalAmount: result.totalAmount, itemCount: result.itemCount, state: withStockView_(getState_()) };
  },
  // السلف والخصومات الشهرية — a staff/supplier advance or monthly loan
  // (سُلفة / سداد مقدم). Simplest possible record: a single Ledger
  // entry, no running-balance table. Always shiftId: null,
  // paidFromDrawer: false (مستقلة تماماً عن إيراد اليوم — never tied to
  // a shift/drawer) and expenseScope: "monthly" (excluded from
  // isOperationalExpense/Daily Expenses on the frontend; counted only
  // in computeMonthFinancials' "إجمالي السلف والخصومات الشهرية" line,
  // subtracted from Net Profit at month-end). Mirrors Code.gs's
  // recordStaffAdvance_ exactly.
  recordStaffAdvance(body) {
    requireRole_(body.username, ["admin"]);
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
      // that helper (in ./lib/shifts) for the date-shifting bug this avoids.
      ts = body.date ? cairoMiddayTimestamp_(body.date) : Date.now();
      if (Number.isNaN(ts)) return { ok: false, error: "Invalid date." };
    }
    const entry = {
      id: newId_("ledg"), ts, amount: Number(body.amount), direction: "outflow", type: "staffAdvance",
      category: "Staff Advance / سلف العاملين",
      description: "سلفة - " + body.recipientName + (body.reason ? " — " + body.reason : ""),
      supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
      paidFromDrawer: fromDrawer, shiftId, materialId: null, qty: null, unitCost: null,
      paymentSource: fromDrawer ? "cash_drawer" : "monthly_payment", paymentStatus: "paid",
      expenseDate: fromDrawer ? expenseDateForShift_(shiftId, ts) : formatDateLabel_(ts),
      expenseScope: fromDrawer ? "daily_shift" : "monthly",
    };
    appendObject_("Ledger", entry);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_LOGGED", shiftId,
      description: body.username + " logged an advance of " + Number(body.amount).toFixed(2) + " EGP to " + body.recipientName
        + (fromDrawer
          ? " (paid from the cash drawer — reduces this shift's expected cash; deducted from Monthly P&L at month-end)"
          : " (السلف والخصومات الشهرية — Monthly Revenue, deducted only from Monthly P&L at month-end)"),
    });
    return { ok: true, ledgerId: entry.id };
  },
  recordSupplierPayment(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const deps = { readObjects_, appendObject_, newId_, expenseDateForShift_ };
    const result = bizRecordSupplierPayment_(deps, body);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
      shiftId: result.shiftId || null,
      description: body.username + " recorded a payment of " + Number(body.amount).toFixed(2) + " EGP to a supplier via " + body.paymentSource
        + " (" + (body.expenseScope === "monthly" ? "Monthly Consolidated Expense" : "Daily Shift Expense") + ")",
    });
    return { ok: true, paymentId: result.paymentId };
  },
  getSupplierBalances(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { balances: bizGetSupplierBalances_({ readObjects_ }) };
  },
  getSupplierLedger(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    if (!body.supplierId) return { ok: false, error: "Supplier is required." };
    return { ok: true, ledger: bizGetSupplierLedger_({ readObjects_ }, body.supplierId) };
  },
  deletePurchase(body) {
    // Admin-only per explicit request — deleting a logged expense/purchase
    // is a real financial correction, not a routine cashier action.
    requireRole_(body.username, ["admin"]);
    const entryBefore = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
    const result = bizDeletePurchase_({ readObjects_, deleteObjectById_ }, body.ledgerId);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_DELETED",
      description: body.username + " deleted a logged expense — " +
        (entryBefore ? Number(entryBefore.amount).toFixed(2) + " EGP, \"" + (entryBefore.description || entryBefore.category) + "\"" : body.ledgerId),
      before: entryBefore ? { amount: entryBefore.amount, description: entryBefore.description, category: entryBefore.category } : null,
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
  updatePurchase(body) {
    // Admin-only per explicit request — matches deletePurchase's
    // existing restriction, so editing and deleting a procurement
    // entry are consistently gated the same way.
    requireRole_(body.username, ["admin"]);
    const result = bizUpdatePurchase_({ readObjects_, updateObjectById_ }, body);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
      description: body.username + " edited a procurement entry",
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
  deleteSupplierInvoice(body) {
    // Admin-only per explicit request — deleting a supplier invoice is
    // a real financial correction, not a routine cashier action.
    requireRole_(body.username, ["admin"]);
    const result = bizDeleteSupplierInvoice_({ readObjects_, deleteObjectById_ }, body.invoiceId);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EXPENSE_LOGGED",
      description: body.username + " deleted a supplier invoice",
    });
    return { ok: true, state: withStockView_(getState_()) };
  },

  // Admin-only, requires typing the exact confirmation phrase plus the
  // admin's own password — same pattern as this app's other tools that
  // bypass a real safety check, since this deliberately removes the
  // "stock already used" protection the normal delete enforces.
  forceDeleteSupplierInvoice(body) {
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "FORCE DELETE") return { ok: false, error: "Type FORCE DELETE exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was deleted." };
    const invoiceBefore = readObjects_("PurchaseInvoices").find((i) => i.id === body.invoiceId);
    const result = bizForceDeleteSupplierInvoice_({ readObjects_, deleteObjectById_ }, body.invoiceId);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "SUPPLIER_INVOICE_FORCE_DELETED",
      description: body.username + " force-deleted a supplier invoice" +
        (invoiceBefore ? " — " + invoiceBefore.totalAmount.toFixed(2) + " EGP from " + invoiceBefore.supplierName + " (bypassed the already-used stock check)" : ""),
      before: invoiceBefore || null,
    });
    return { ok: true, state: withStockView_(getState_()) };
  },

  updateSupplierInvoice(body) {
    // Admin-only per explicit request.
    requireRole_(body.username, ["admin"]);
    const result = bizUpdateSupplierInvoice_({ readObjects_, updateObjectById_ }, body);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_LOGGED",
      description: body.username + " edited a supplier invoice",
    });
    return { ok: true, state: withStockView_(getState_()) };
  },

  deleteSupplierPayment(body) {
    // Admin-only per explicit request.
    requireRole_(body.username, ["admin"]);
    const paymentBefore = readObjects_("SupplierPayments").find((p) => p.id === body.paymentId);
    const result = bizDeleteSupplierPayment_({ readObjects_, deleteObjectById_ }, body.paymentId);
    if (!result.ok) return result;
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DELETED",
      description: body.username + " deleted a supplier payment" +
        (paymentBefore ? " — " + paymentBefore.amount.toFixed(2) + " EGP" : ""),
      before: paymentBefore || null,
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
  clearExpensesLedger(body) {
    // Admin-only, permanently deletes real financial history — same
    // typed-confirmation-phrase + password re-auth safety level as
    // Force Delete Invoice, since there's no undo for this.
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "CLEAR LEDGER") return { ok: false, error: "Type CLEAR LEDGER exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was cleared." };
    const result = bizClearExpensesLedger_({ readObjects_, deleteObjectById_ });
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "EXPENSES_LEDGER_CLEARED",
      description: body.username + " cleared the entire Expenses Ledger — " + result.count + " settlement(s) totaling " + result.totalCleared.toFixed(2) + " EGP permanently deleted.",
      // NOT the full clearedRecords array here — that grows unbounded
      // with how many settlements ever existed (hundreds after months
      // of real use), and a single audit log cell has a hard 50,000
      // character ceiling once this data is exported to the cloud.
      // The description above already carries the count and total in
      // human-readable form; a small sample is enough context for
      // anyone reviewing this specific log entry without risking that
      // limit.
      before: { clearedRecordsSample: result.clearedRecords.slice(0, 20), count: result.count, totalCleared: result.totalCleared },
      after: { count: 0 },
    });
    return { ok: true, count: result.count, totalCleared: result.totalCleared, state: withStockView_(getState_()) };
  },
  exportAllData(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing exported." };
    return { ok: true, ...buildExportSnapshot_() };
  },
  getInventorySnapshots(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const all = readObjects_("InventorySnapshots");
    const items = body.month ? all.filter((s) => s.month === body.month) : all;
    return { items: items.sort((a, b) => a.materialName.localeCompare(b.materialName)) };
  },
  getInventorySnapshotMonths(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const months = Array.from(new Set(readObjects_("InventorySnapshots").map((s) => s.month))).sort().reverse();
    return { months };
  },
  // Reason codes a variance can be attributed to — required whenever
  // the count doesn't match the system figure, so every stock
  // adjustment has an accountable explanation on record, not just a
  // number that silently changed. (Validated below via reasonLabels'
  // own keys, not a separate list.)
  setActualStock(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
    if (!material) return { ok: false, error: "Material not found" };
    const actual = Number(body.actualStock);
    if (isNaN(actual) || actual < 0) return { ok: false, error: "Enter a valid quantity" };
    const batches = readObjects_("Batches");
    const remaining = batches.filter((b) => b.materialId === body.materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
    // variance is measured against the ROUNDED remaining (what the screen
    // shows); the actual batch adjustment uses the precise difference so
    // the balance lands on the counted number exactly, no float residue.
    const variance = Math.round((Math.round(actual * 100) / 100 - Math.round(remaining * 100) / 100) * 100) / 100;
    const preciseDiff = Math.round((actual - remaining) * 1e6) / 1e6;
    const reasonLabels = {
      unrecordedWastage: "Unrecorded Wastage", unbilledConsumption: "Unbilled Consumption",
      entryError: "Entry Error", shiftDiscrepancy: "Shift Discrepancy", other: "Other",
    };
    if (Math.abs(variance) > 1e-9 && !reasonLabels[body.reason]) {
      return { ok: false, error: "Select a reason for this variance before saving." };
    }

    // Actually reconciles the system's tracked stock to match the
    // physical count — a deficit write-off consumes existing batches
    // (oldest first, same as a sale would), a surplus adds one new
    // batch for the difference. Without this, actualStock was only
    // ever a separate comparison figure that never fed back into
    // materialRemaining_ — the discrepancy would have been recorded,
    // but the system's own stock figure would keep silently drifting
    // from reality exactly as before.
    const touchedBatchIds = [];
    let newBatch = null;
    if (preciseDiff < -1e-9) {
      const res = consumeFifo_(batches, body.materialId, Math.abs(preciseDiff));
      touchedBatchIds.push(...res.touched);
    } else if (preciseDiff > 1e-9) {
      const res = restoreFifo_(batches, body.materialId, preciseDiff, Number(material.unitCost) || 0, Date.now(), "auditAdjustment");
      newBatch = res.newBatch;
    }
    touchedBatchIds.forEach((id) => {
      const b = batches.find((x) => x.id === id);
      if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
    });
    if (newBatch) appendObject_("Batches", newBatch);

    updateObjectById_("RawMaterials", body.materialId, { actualStock: actual, actualStockUpdatedAt: Date.now(), actualStockUpdatedBy: body.username });

    // Variance from a stock audit is NOT posted as an expense/Ledger
    // write-off (that double-counted cost already reflected via normal
    // consumption/waste, and polluted expense totals) — it's recorded
    // purely as an audit trail entry below, surfaced in the dedicated
    // Stock Variance & Audit Report instead. Mirrors the same fix on
    // the Google Apps Script backend (setActualStock case).
    const unitCost = Number(material.unitCost) || 0;
    const varianceValue = Math.round(Math.abs(variance) * unitCost * 100) / 100;

    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "ACTUAL_STOCK_SET",
      description: material.name + ": Actual Stock set to " + actual + " " + material.unit
        + (Math.abs(variance) > 1e-9 ? " (variance " + variance + ", reason: " + reasonLabels[body.reason] + ")" : " (no variance)"),
      before: { systemRemaining: remaining },
      after: {
        materialId: body.materialId, materialName: material.name, unit: material.unit,
        expectedStock: remaining, actualStock: actual, variance, unitCost, varianceValue,
        reason: body.reason || null,
      },
    });
    return { ok: true, variance, state: withStockView_(getState_()) };
  },

  // ---- Procurement ----
  submitPurchase(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    if (!body.materialId || !body.qty || !body.unitCost) return { ok: false, error: "Material, quantity, and cost are required." };
    const paymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
    let paymentSource = null;
    if (paymentStatus === "paid") {
      const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
      if (validSources.indexOf(body.paymentSource) === -1) return { ok: false, error: "Select a payment source." };
      paymentSource = body.paymentSource;
    }
    // خيارات طريقة الخصم — Monthly Payment is ALWAYS monthly scope on
    // its own (it's never tied to a shift's drawer by definition); Out
    // of Pocket can optionally be either, via the client's own toggle;
    // a Cash Drawer purchase is physically tied to whichever shift's
    // drawer the cash came out of, so it's always daily_shift
    // regardless of what the client sends. Mirrors
    // recordSupplierPayment_/Code.gs's handleSubmitPurchase_ exactly.
    const expenseScope = paymentSource === "monthly_payment"
      ? "monthly"
      : paymentSource === "out_of_pocket" && body.expenseScope === "monthly"
      ? "monthly"
      : "daily_shift";
    // Admin-only backdating, mirroring submitBackdatedExpense exactly:
    // a raw-material purchase logged after the fact against an
    // already-closed shift, so it reports under that historical day
    // instead of today's.
    let targetShift = null;
    if (body.targetShiftId) {
      requireRole_(body.username, ["admin"]);
      const shifts = readObjects_("Shifts");
      targetShift = shifts.find((sh) => sh.id === body.targetShiftId);
      if (!targetShift) return { ok: false, error: "Shift not found." };
      if (!targetShift.closedAt) return { ok: false, error: "That shift is still open — use the normal purchase form instead, not backdating." };
    }
    const receiptUrl = body.receiptBase64 ? saveReceiptLocally_(body.receiptBase64, "receipt-" + Date.now() + ".jpg") : null;
    const amount = Number(body.qty) * Number(body.unitCost);
    // Cashiers log restocks / supplier purchases during their shift and
    // stock must update immediately (clearing any negative balance), so
    // they are applied right away, attributed to the cashier's username.
    const isAdmin = role === "admin" || role === "cashier";
    const ts = targetShift ? targetShift.closedAt - 1000 : Date.now();
    // Monthly Consolidated: deliberately untied from any shift and
    // never touches drawer math, exactly like recordSupplierPayment's
    // own expenseScope handling -- the material still arrives either
    // way, this only changes which shift's (if any) cash
    // reconciliation it's counted against.
    const resolvedShiftId = expenseScope === "monthly" ? null : (targetShift ? targetShift.id : (body.shiftId || null));
    const entry = {
      id: newId_("ledg"), ts, amount, direction: "outflow", type: body.purchaseType,
      category: body.category || "Procurement", description: (body.description || "") + (targetShift ? " (backdated)" : ""), supplierId: body.supplierId || null,
      staffUsername: body.username, status: targetShift ? "approved" : isAdmin ? "approved" : "pending", receiptUrl,
      paidFromDrawer: expenseScope === "monthly" ? false : (paymentStatus === "paid" && paymentSource === "cash_drawer"), paymentSource, paymentStatus,
      shiftId: resolvedShiftId,
      materialId: body.materialId, qty: body.qty, unitCost: body.unitCost,
      backdated: !!targetShift,
      expenseScope,
      // Bound to the shift this purchase actually belongs to (current
      // active, or the backdated target) via expenseDateForShift_, not
      // recomputed from "now" -- same reasoning as submitExpense's
      // expenseDate, so Reports.tsx's Expenses History/Selected Day
      // Expenses group this purchase under the correct business day
      // even when it has no shiftId at all (falls back to the ts).
      // Still looked up from the ACTUAL shift/target (not
      // resolvedShiftId) -- this is just "what day did this happen
      // on", independent of expenseScope.
      expenseDate: expenseDateForShift_(targetShift ? targetShift.id : body.shiftId, ts),
    };
    appendObject_("Ledger", entry);
    // A Monthly Consolidated purchase was never tied to resolvedShiftId
    // in the first place, so there's no shift drawer to recalculate --
    // this only runs for a daily_shift-scope backdated purchase.
    if (targetShift && resolvedShiftId) {
      const result = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), targetShift);
      if (result.ok) {
        updateObjectById_("Shifts", targetShift.id, { expectedCash: result.after.expectedCash, discrepancy: result.after.discrepancy });
      }
    }
    if (isAdmin) {
      // The material physically arrives either way — receiving it on
      // credit (unpaid) doesn't change that it's now in stock, only
      // whether cash has left the drawer for it yet.
      appendObject_("Batches", { id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null, qtyPurchased: body.qty, qtyRemaining: body.qty, unitCost: body.unitCost, purchasedAt: entry.ts, source: body.purchaseType === "stockedBatch" ? "stockedBatch" : "dailyFresh", ledgerId: entry.id });
      // "Most Recent Purchase Unit Cost" replaces average-cost logic —
      // every approved purchase becomes the new reference cost, both for
      // display and for future FIFO batch valuation defaults.
      updateObjectById_("RawMaterials", body.materialId, { unitCost: Number(body.unitCost), lastPurchaseCost: Number(body.unitCost) });
    }
    logActivity_({
      actorUsername: body.username, actorRole: role, actionType: "EXPENSE_LOGGED", shiftId: entry.shiftId,
      description: (isAdmin ? "Logged & auto-approved" : "Submitted (pending)") + " " + body.purchaseType + ": " + body.qty + " " + body.materialId + " for " + amount.toFixed(2) + " EGP (" + paymentStatus + ")",
      after: { status: entry.status, amount, materialId: body.materialId, qty: body.qty, paymentStatus },
    });
    return { ok: true, status: entry.status, entry };
  },
  submitExpense(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    if (!body.itemName) return { ok: false, error: "Item/expense description is required." };
    // Optional Inventory Sync: ties this general/daily expense to an
    // actual Raw Material purchase (e.g. a cleaning supply or
    // ingredient bought via petty cash/out-of-pocket), so stock
    // updates the same way a Daily/Stocked Purchase does -- mirrors
    // addFixedMonthlyCost's own Inventory Sync block exactly. When a
    // material is linked, the total is always qty * unit price, never
    // a separately-entered amount, so the ledger total and the stock
    // value booked in Batches can never disagree.
    let material = null;
    let qty = null;
    let unitCost = null;
    let amount;
    if (body.materialId) {
      material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
      if (!material) return { ok: false, error: "Material not found." };
      qty = Number(body.qty);
      unitCost = Number(body.unitCost);
      if (!(qty > 0)) return { ok: false, error: "Enter a valid quantity for the selected material." };
      if (!(unitCost > 0)) return { ok: false, error: "Enter a valid unit price for the selected material." };
      amount = qty * unitCost;
    } else {
      if (!body.amount) return { ok: false, error: "Amount is required." };
      amount = Number(body.amount);
    }
    const paymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
    // Unpaid: no money has left anything yet, so there's genuinely no
    // payment source to record — paidFromDrawer stays false, which is
    // also exactly what already keeps this out of the active shift's
    // expected-cash calculation (that logic already filters on
    // paidFromDrawer, so an unpaid expense is automatically excluded
    // without needing any special-case handling there).
    let paymentSource = null;
    if (paymentStatus === "paid") {
      const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
      if (validSources.indexOf(body.paymentSource) === -1) return { ok: false, error: "Select a payment source." };
      paymentSource = body.paymentSource;
    }
    // Monthly Payment is always monthly scope on its own -- never tied
    // to a shift's drawer, same as handleSubmitPurchase_'s/
    // recordSupplierPayment_'s own expenseScope handling.
    const expenseScope = paymentSource === "monthly_payment" ? "monthly" : "daily_shift";
    const resolvedShiftId = expenseScope === "monthly" ? null : (body.shiftId || null);
    const receiptUrl = body.receiptBase64 ? saveReceiptLocally_(body.receiptBase64, "receipt-" + Date.now() + ".jpg") : null;
    const isAdmin = role === "admin";
    const ts = Date.now();
    const entry = {
      id: newId_("ledg"), ts, amount, direction: "outflow", type: "midShiftPurchase",
      category: body.category || "Expense", description: body.itemName + (body.notes ? " — " + body.notes : ""),
      supplierId: body.supplierId || null, staffUsername: body.username, status: isAdmin ? "approved" : "pending",
      receiptUrl, paidFromDrawer: paymentStatus === "paid" && paymentSource === "cash_drawer",
      shiftId: resolvedShiftId, materialId: body.materialId || null, qty, unitCost,
      paymentSource, paymentStatus, expenseScope,
      // Bound to the CURRENT ACTIVE SHIFT's own business day whenever a
      // shift is open (recomputed from the shift's openedAt -- see
      // expenseDateForShift_ above for why that's not a lookup of the
      // shift's stored BusinessDays.label), not recomputed from "now".
      // A shift stays open across the 8 AM cutover in either direction,
      // so re-deriving the label from a fresh timestamp at submit time
      // can disagree with the shift it's actually being logged into —
      // this keeps every expense filed under the SAME business day as
      // the rest of its shift's activity. Falls back to the timestamp
      // only when no shift is open at all (expenseDateForShift_ below).
      expenseDate: expenseDateForShift_(body.shiftId, ts),
    };
    appendObject_("Ledger", entry);
    // Only an admin's instantly-approved expense injects stock right
    // away -- a pending cashier submission waits for approvePurchase
    // (which already generically adds the linked Batches row for any
    // pending Ledger entry carrying materialId+qty, regardless of
    // type) to do it at approval time instead, exactly like a normal
    // material purchase.
    if (isAdmin && material) {
      appendObject_("Batches", { id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null, qtyPurchased: qty, qtyRemaining: qty, unitCost, purchasedAt: ts, source: "dailyFresh", ledgerId: entry.id });
      updateObjectById_("RawMaterials", body.materialId, { unitCost, lastPurchaseCost: unitCost });
    }
    logActivity_({
      actorUsername: body.username, actorRole: role, actionType: "EXPENSE_LOGGED", shiftId: entry.shiftId,
      description: (isAdmin ? "Logged & auto-approved" : "Submitted (pending)") + " expense: " + body.itemName + " for " + amount.toFixed(2) + " EGP (" + paymentStatus + ")"
        + (material ? " — " + qty + " " + material.unit + " of " + material.name + " added to stock" : ""),
      after: { status: entry.status, amount, itemName: body.itemName, paymentStatus },
    });
    return { ok: true, status: entry.status, entry };
  },
  // Admin-only: inserts an expense directly into an ALREADY-CLOSED
  // shift's expense log (not the active shift), then immediately
  // re-runs that shift's expected-cash/discrepancy calculation so its
  // stored numbers — and therefore every daily/monthly report, P&L
  // view, and safe/cashbox figure derived from them — reflect the
  // backdated cost from now on. Every field mirrors submitExpense's
  // shape exactly so this entry is indistinguishable from a normal
  // one everywhere else in the app (Ledger table, Executive Ledger,
  // per-shift expense list) — the only difference is which shift it
  // lands in and when it was actually logged.
  submitBackdatedExpense(body) {
    requireRole_(body.username, ["admin"]);
    if (!body.itemName) return { ok: false, error: "Item/expense description is required." };
    if (!body.targetShiftId) return { ok: false, error: "Select which closed shift this expense belongs to." };
    // Optional Inventory Sync — same as submitExpense's own block
    // above; always admin-only here, so it injects stock immediately,
    // exactly like submitPurchase's backdated path.
    let material = null;
    let qty = null;
    let unitCost = null;
    let amount;
    if (body.materialId) {
      material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
      if (!material) return { ok: false, error: "Material not found." };
      qty = Number(body.qty);
      unitCost = Number(body.unitCost);
      if (!(qty > 0)) return { ok: false, error: "Enter a valid quantity for the selected material." };
      if (!(unitCost > 0)) return { ok: false, error: "Enter a valid unit price for the selected material." };
      amount = qty * unitCost;
    } else {
      if (!body.amount) return { ok: false, error: "Amount is required." };
      amount = Number(body.amount);
    }
    const shifts = readObjects_("Shifts");
    const shift = shifts.find((sh) => sh.id === body.targetShiftId);
    if (!shift) return { ok: false, error: "Shift not found." };
    if (!shift.closedAt) return { ok: false, error: "That shift is still open — use the normal expense form instead, not backdating." };
    const paymentStatus = body.paymentStatus === "unpaid" ? "unpaid" : "paid";
    let paymentSource = null;
    if (paymentStatus === "paid") {
      const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
      if (validSources.indexOf(body.paymentSource) === -1) return { ok: false, error: "Select a payment source." };
      paymentSource = body.paymentSource;
    }
    // Monthly Payment is always monthly scope on its own -- untied from
    // the target shift's own drawer, same as submitPurchase's backdated
    // monthly-scope path. The shift is still used for ts/expenseDate
    // (this is a historical filing date, not a drawer link), but its
    // own expected-cash is never recalculated for a monthly-scope entry.
    const expenseScope = paymentSource === "monthly_payment" ? "monthly" : "daily_shift";
    const resolvedShiftId = expenseScope === "monthly" ? null : shift.id;
    const receiptUrl = body.receiptBase64 ? saveReceiptLocally_(body.receiptBase64, "receipt-" + Date.now() + ".jpg") : null;
    // Timestamped one second before the shift actually closed, so it
    // sorts as having happened DURING that shift (before its closing
    // event) for every ts-ordered view and every date-range report —
    // never "now", which would misfile it into today's numbers
    // instead of the historical day it's meant to belong to.
    const backdatedTs = shift.closedAt - 1000;
    const entry = {
      id: newId_("ledg"), ts: backdatedTs, amount, direction: "outflow", type: "midShiftPurchase",
      category: body.category || "Expense", description: body.itemName + (body.notes ? " — " + body.notes : "") + " (backdated)",
      supplierId: body.supplierId || null, staffUsername: body.username, status: "approved",
      receiptUrl, paidFromDrawer: paymentStatus === "paid" && paymentSource === "cash_drawer",
      shiftId: resolvedShiftId, materialId: body.materialId || null, qty, unitCost,
      paymentSource, paymentStatus, backdated: true, expenseScope,
      // Bound to the TARGET shift's own business day (its openedAt, via
      // expenseDateForShift_), not recomputed from its close time -- this
      // is what makes it show up under the exact historical day it's
      // meant to belong to in Reports.tsx's Expenses History table,
      // instead of silently vanishing into whichever business day happens
      // to be selected when someone views that page.
      expenseDate: expenseDateForShift_(shift.id, backdatedTs),
    };
    appendObject_("Ledger", entry);
    if (material) {
      appendObject_("Batches", { id: newId_("batch"), materialId: body.materialId, supplierId: body.supplierId || null, qtyPurchased: qty, qtyRemaining: qty, unitCost, purchasedAt: backdatedTs, source: "dailyFresh", ledgerId: entry.id });
      updateObjectById_("RawMaterials", body.materialId, { unitCost, lastPurchaseCost: unitCost });
    }
    // A Monthly Payment entry was never tied to resolvedShiftId in the
    // first place, so there's no shift drawer to recalculate.
    const result = resolvedShiftId ? bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), shift) : { ok: false };
    if (result.ok) {
      updateObjectById_("Shifts", shift.id, { expectedCash: result.after.expectedCash, discrepancy: result.after.discrepancy });
    }
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "BACKDATED_EXPENSE_LOGGED", shiftId: shift.id,
      description: "Admin " + body.username + " added EGP " + amount.toFixed(2) + " expense to closed Shift #" + shift.id + " on " + formatDateLabel_(shift.closedAt)
        + (material ? " — " + qty + " " + material.unit + " of " + material.name + " added to stock" : ""),
      before: result.ok ? result.before : undefined,
      after: result.ok ? { ...result.after, entryId: entry.id, amount, itemName: body.itemName } : { entryId: entry.id, amount, itemName: body.itemName },
    });
    return { ok: true, entry, recalculated: result.ok ? result.after : null, state: withStockView_(getState_()) };
  },
  // Admin-only: edits the amount/category/description/payment source --
  // and now the business-day date -- of an already-recorded expense
  // (normal or backdated). Never touches ts/shiftId here: WHICH SHIFT'S
  // DRAWER it hit (and therefore that shift's own cash reconciliation)
  // stays exactly as recorded; expenseDate is deliberately its own
  // independent field precisely so a misfiled REPORTING date can be
  // corrected without disturbing shift-level cash accounting. If the
  // entry belongs to an already-closed shift, immediately re-runs that
  // shift's expected-cash formula (the same one backdated expenses
  // trigger) so its stored numbers stay truthful.
  editExpense(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("Ledger").find((l) => l.id === body.id);
    if (!before) return { ok: false, error: "Entry not found." };
    if (before.type === "sale" || before.type === "supplierPayment" || before.type === "fixedMonthlyCost") {
      return { ok: false, error: "This entry type can't be edited here." };
    }
    const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
    const patch = body.patch || {};
    const safePatch = {};
    if (patch.amount !== undefined) {
      const amt = Number(patch.amount);
      if (!amt || amt <= 0) return { ok: false, error: "Amount must be greater than zero." };
      safePatch.amount = amt;
    }
    // A staff advance's category and payment source are fixed at creation
    // (flipping a Monthly Revenue advance to the drawer here would leave
    // it with paidFromDrawer but no shift) -- only amount, description
    // and date can change.
    const isAdvanceEdit = before.type === "staffAdvance";
    if (patch.category !== undefined && !isAdvanceEdit) safePatch.category = patch.category;
    if (patch.description !== undefined) safePatch.description = patch.description;
    if (patch.paymentSource !== undefined && !isAdvanceEdit) {
      if (validSources.indexOf(patch.paymentSource) === -1) return { ok: false, error: "Invalid payment source." };
      safePatch.paymentSource = patch.paymentSource;
      // An unpaid (debt) entry has no payment source to begin with --
      // use Settle Expense for that, not this action.
      if (before.paymentStatus !== "unpaid") {
        safePatch.paidFromDrawer = patch.paymentSource === "cash_drawer";
        // Switching an entry TO Monthly Payment always re-forces monthly
        // scope here too, same rule as every creation point -- an admin
        // correcting the source shouldn't leave a stale "daily_shift"
        // scope behind it. Switching AWAY from it leaves scope as-is
        // (out_of_pocket's scope is a separate, independent choice).
        if (patch.paymentSource === "monthly_payment") safePatch.expenseScope = "monthly";
      }
    }
    if (patch.expenseDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.expenseDate)) return { ok: false, error: "Date must be in YYYY-MM-DD format." };
      safePatch.expenseDate = patch.expenseDate;
    }
    updateObjectById_("Ledger", body.id, safePatch);
    const after = Object.assign({}, before, safePatch);
    let recalculated = null;
    if (before.shiftId) {
      const shift = readObjects_("Shifts").find((sh) => sh.id === before.shiftId);
      if (shift && shift.closedAt) {
        const result = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), shift);
        if (result.ok) {
          updateObjectById_("Shifts", shift.id, { expectedCash: result.after.expectedCash, discrepancy: result.after.discrepancy });
          recalculated = result.after;
        }
      }
    }
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_EDITED", shiftId: before.shiftId,
      description: "Admin " + body.username + " edited expense \"" + before.description + "\"" +
        (before.shiftId ? " (Shift #" + before.shiftId + ")" : "") +
        (safePatch.amount !== undefined ? " — EGP " + Number(before.amount).toFixed(2) + " -> EGP " + safePatch.amount.toFixed(2) : "") +
        (safePatch.expenseDate !== undefined ? " — moved from " + (before.expenseDate || "unknown date") + " to " + safePatch.expenseDate : ""),
      before, after,
    });
    return { ok: true, entry: after, recalculated };
  },
  // Admin-only: permanently removes an already-recorded expense (normal
  // or backdated). If it belonged to an already-closed shift, that
  // shift's expected-cash/discrepancy is immediately recalculated
  // without the deleted entry, exactly as an edit does.
  deleteExpense(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("Ledger").find((l) => l.id === body.id);
    if (!before) return { ok: false, error: "Entry not found." };
    if (before.type === "sale" || before.type === "supplierPayment" || before.type === "fixedMonthlyCost") {
      return { ok: false, error: "This entry type can't be deleted here." };
    }
    // Same safety rule as deleting a normal purchase/fixed cost: if
    // this expense's optional Inventory Sync batch has already been
    // touched by a sale/waste/etc, deleting it would either leave
    // stock silently inflated (batch kept, ledger gone) or make the
    // batch's own qtyRemaining impossible to account for. Block it
    // instead.
    const linkedBatch = findLinkedBatch(readObjects_, body.id);
    if (linkedBatch && !batchIsUntouched(linkedBatch)) {
      const used = Number(linkedBatch.qtyPurchased) - Number(linkedBatch.qtyRemaining);
      return { ok: false, error: "Can't delete — " + used + " of the " + linkedBatch.qtyPurchased + " added to stock has already been used in sales or waste. Nothing was changed." };
    }
    const ok = deleteObjectById_("Ledger", body.id);
    if (ok && linkedBatch) deleteObjectById_("Batches", linkedBatch.id);
    let recalculated = null;
    if (ok && before.shiftId) {
      const shift = readObjects_("Shifts").find((sh) => sh.id === before.shiftId);
      if (shift && shift.closedAt) {
        const result = bizRecalculateClosedShift_(readSessions_(), readObjects_("Ledger"), shift);
        if (result.ok) {
          updateObjectById_("Shifts", shift.id, { expectedCash: result.after.expectedCash, discrepancy: result.after.discrepancy });
          recalculated = result.after;
        }
      }
    }
    if (ok) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DELETED", shiftId: before.shiftId,
        description: "Admin " + body.username + " deleted expense \"" + before.description + "\" — EGP " + Number(before.amount).toFixed(2) +
          (before.shiftId ? " (Shift #" + before.shiftId + ")" : ""),
        before,
      });
    }
    return { ok, recalculated };
  },
  // Admin-only, password-confirmed data repair: recomputes expenseDate
  // for every Ledger entry whose CURRENT label (stored, or derived from
  // ts if never set) or CORRECTED label falls inside [fromDate, toDate]
  // -- mirrors the Google Apps Script version exactly (Code.gs's
  // backfillExpenseDates case / recomputeExpenseDate_). Needed because
  // expenseDate is written once at creation and never recomputed on its
  // own: an entry logged before the Cairo-timezone fix (expenseDateForShift_
  // above) shipped keeps whatever (possibly wrong) label it got, forever.
  backfillExpenseDates(body) {
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "FIX DATES") return { ok: false, error: "Type FIX DATES exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was changed." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(body.toDate)) {
      return { ok: false, error: "Pick a valid date range." };
    }
    const from = body.fromDate <= body.toDate ? body.fromDate : body.toDate;
    const to = body.fromDate <= body.toDate ? body.toDate : body.fromDate;
    const shiftsById = {};
    readObjects_("Shifts").forEach((sh) => { shiftsById[sh.id] = sh; });
    const SHIFT_DATED_LEDGER_TYPES = ["midShiftPurchase", "stockedBatch", "dailyFresh"];
    const recompute = (entry) => {
      if (SHIFT_DATED_LEDGER_TYPES.indexOf(entry.type) === -1) return entry.expenseDate || null;
      if (entry.shiftId) {
        const shift = shiftsById[entry.shiftId];
        if (shift) return businessDayLabelForTs_(shift.openedAt);
      }
      return businessDayLabelForTs_(entry.ts);
    };
    const corrections = [];
    readObjects_("Ledger").forEach((entry) => {
      const currentLabel = entry.expenseDate || businessDayLabelForTs_(entry.ts);
      const corrected = recompute(entry);
      const currentInRange = currentLabel >= from && currentLabel <= to;
      const correctedInRange = corrected && corrected >= from && corrected <= to;
      if (!currentInRange && !correctedInRange) return;
      if (corrected && corrected !== entry.expenseDate) {
        updateObjectById_("Ledger", entry.id, { expenseDate: corrected });
        corrections.push({ id: entry.id, description: entry.description, amount: entry.amount, shiftId: entry.shiftId || null, from: entry.expenseDate || null, to: corrected });
      }
    });
    if (corrections.length) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DATES_BACKFILLED",
        description: "Admin " + body.username + " recalculated expense dates for " + corrections.length +
          " entr" + (corrections.length === 1 ? "y" : "ies") + " between " + from + " and " + to,
        before: { fromDate: from, toDate: to }, after: { count: corrections.length, corrections },
      });
    }
    return { ok: true, count: corrections.length, corrections };
  },
  // Admin-only, password-confirmed data repair for supplier debt
  // payments recorded before the "critical accounting mismatch" fix
  // shipped -- mirrors Code.gs's resyncSupplierPaymentExpenses case
  // exactly (see that case's comment for the full reasoning).
  resyncSupplierPaymentExpenses(body) {
    requireRole_(body.username, ["admin"]);
    if (body.confirmText !== "RESYNC PAYMENTS") return { ok: false, error: "Type RESYNC PAYMENTS exactly to confirm." };
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was changed." };
    const result = bizResyncSupplierPaymentExpenses_({ readObjects_, updateObjectById_, expenseDateForShift_ });
    if (result.count) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_DATES_BACKFILLED",
        description: "Admin " + body.username + " resynced " + result.count +
          " supplier debt payment entr" + (result.count === 1 ? "y" : "ies") + " (expense date / category / linked payment)",
        after: { count: result.count, corrections: result.corrections },
      });
    }
    return result;
  },
  getUnpaidExpenses(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("Ledger").filter((l) => l.paymentStatus === "unpaid" && l.status === "approved").sort((a, b) => b.ts - a.ts) };
  },
  settleExpense(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    const validSources = ["cash_drawer", "out_of_pocket", "monthly_payment"];
    if (validSources.indexOf(body.paymentSource) === -1) return { ok: false, error: "Select a payment source." };
    const entry = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
    if (!entry) return { ok: false, error: "Entry not found." };
    if (entry.paymentStatus !== "unpaid") return { ok: false, error: "This entry is not marked unpaid." };
    const paidFromDrawer = body.paymentSource === "cash_drawer";
    // Settling with Monthly Payment is always monthly scope, same
    // forcing rule as every creation point -- this entry's original
    // shiftId (set back when it was first logged as a debt) is cleared
    // so it never lands against any shift's drawer reconciliation.
    const patch = body.paymentSource === "monthly_payment"
      ? { paymentStatus: "paid", paymentSource: body.paymentSource, paidFromDrawer: false, expenseScope: "monthly", shiftId: null }
      : { paymentStatus: "paid", paymentSource: body.paymentSource, paidFromDrawer };
    // The cash actually leaves the drawer NOW, at settlement — not
    // whenever this was first logged as a debt (which could be a
    // shift that's already closed). Re-stamping shiftId to whichever
    // shift is active right now is what makes a settled debt actually
    // count against THAT shift's expected cash; leaving the original
    // shiftId meant a debt settled after its original shift closed
    // would never reduce any shift's expected cash at all, silently
    // making every later shift look like it's short exactly that much.
    if (paidFromDrawer) {
      const state = getState_();
      if (state.activeShiftId) patch.shiftId = state.activeShiftId;
    }
    updateObjectById_("Ledger", body.ledgerId, patch);
    logActivity_({
      actorUsername: body.username, actorRole: role, actionType: "EXPENSE_LOGGED", shiftId: patch.shiftId || entry.shiftId,
      description: body.username + " settled a debt: " + entry.description + " — " + entry.amount.toFixed(2) + " EGP now paid via " + body.paymentSource,
      before: { paymentStatus: "unpaid" }, after: patch,
    });
    return { ok: true };
  },
  getPendingApprovals(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("Ledger").filter((l) => l.status === "pending") };
  },
  approvePurchase(body) {
    requireRole_(body.username, ["admin"]);
    const entry = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
    if (!entry) return { ok: false, error: "Entry not found" };
    if (entry.status !== "pending") return { ok: false, error: "Entry is not pending" };
    if (entry.materialId && entry.qty) {
      appendObject_("Batches", { id: newId_("batch"), materialId: entry.materialId, supplierId: entry.supplierId, qtyPurchased: entry.qty, qtyRemaining: entry.qty, unitCost: entry.unitCost, purchasedAt: entry.ts, source: entry.type === "stockedBatch" ? "stockedBatch" : "dailyFresh", ledgerId: entry.id });
    }
    updateObjectById_("Ledger", entry.id, { status: "approved" });
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_APPROVED", shiftId: entry.shiftId, description: "Approved purchase of " + entry.qty + " " + entry.materialId, before: { status: "pending" }, after: { status: "approved" } });
    return { ok: true };
  },
  rejectPurchase(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("Ledger").find((l) => l.id === body.ledgerId);
    updateObjectById_("Ledger", body.ledgerId, { status: "rejected" });
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "EXPENSE_REJECTED", shiftId: before ? before.shiftId : null, description: "Rejected purchase" + (body.reason ? " — " + body.reason : ""), before: { status: "pending" }, after: { status: "rejected" } });
    return { ok: true };
  },
  getLedger(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("Ledger") };
  },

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
  getShiftExpenses(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state = getState_();
    if (!state.activeShiftId) return { items: [] };
    const items = readObjects_("Ledger").filter(
      (l) => l.status === "approved" && l.paidFromDrawer && l.direction === "outflow" && l.shiftId === state.activeShiftId,
    );
    return { items };
  },

  // ---- Voids ----
  requestVoid(body) {
    const role = requireRole_(body.username, ["admin", "cashier"]);
    if (!VOID_REASONS[body.reason]) return { ok: false, error: "Invalid void reason" };
    const state = getState_();
    const room = state.rooms.find((r) => r.id === body.roomId);
    if (!room) return { ok: false, error: "Room not found" };
    const line = room.orders.find((o) => o.menuItemId === body.menuItemId);
    const voidQty = Number(body.qty);
    if (!line) return { ok: false, error: "\"" + body.menuItemId + "\" is not on this table's current bill (it may have been removed or already checked out)." };
    if (isNaN(voidQty) || voidQty <= 0) return { ok: false, error: "Invalid quantity (" + body.qty + ") to void." };
    if (Number(line.qty) < voidQty) return { ok: false, error: "Only " + line.qty + "x \"" + line.name + "\" is on the bill, can't void " + voidQty + "x." };

    let approvingAdmin = null;
    if (role !== "admin" && body.approvingAdminUsername && body.approvingAdminPassword) {
      const authCheck = login_(body.approvingAdminUsername, body.approvingAdminPassword);
      if (!authCheck.ok || authCheck.role !== "admin") return { ok: false, error: "Admin authorization failed." };
      approvingAdmin = authCheck.username;
    }
    const routeUnapproved = role !== "admin" && !approvingAdmin && !!body.routeUnapproved;
    const executesNow = role === "admin" || !!approvingAdmin || routeUnapproved;
    const approverUsername = role === "admin" ? body.username : approvingAdmin;

    const req = {
      id: newId_("void"), ts: Date.now(), roomId: room.id, roomName: room.name,
      menuItemId: body.menuItemId, itemName: line.name, qty: voidQty, unitPrice: line.price,
      billValue: line.price * voidQty, reason: body.reason,
      status: executesNow ? (routeUnapproved ? "unapproved" : "approved") : "pending",
      cashierUsername: body.username, waiterName: body.waiterName || "", shiftId: state.activeShiftId,
      approvedBy: executesNow && !routeUnapproved ? approverUsername : null,
      approvedAt: executesNow && !routeUnapproved ? Date.now() : null,
      cogs: null, applied: false, applyError: null,
    };

    if (executesNow) {
      const batches = readObjects_("Batches");
      const result = applyVoid_(state, batches, req);
      if (result.ok) {
        req.cogs = result.cogs;
        req.applied = true;
        setState_(result.state);
        result.touchedBatchIds.forEach((id) => {
          const b = batches.find((x) => x.id === id);
          if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
        });
        (result.newBatches || []).forEach((b) => appendObject_("Batches", b));
        const reasonCfg = VOID_REASONS[body.reason];
        if (routeUnapproved) {
          appendObject_("Ledger", { id: newId_("ledg"), ts: req.ts, amount: result.cogs, direction: "outflow", type: "manualAdjustment", category: "Unapproved Void — Pending Reconciliation", description: req.qty + "x " + req.itemName + " — " + room.name, supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null, paidFromDrawer: false, shiftId: state.activeShiftId, materialId: null, qty: null, unitCost: null, paymentSource: null });
        } else if (reasonCfg.deductsInventory && result.cogs > 0) {
          appendObject_("Ledger", { id: newId_("ledg"), ts: req.ts, amount: result.cogs, direction: "outflow", type: "manualAdjustment", category: reasonCfg.ledgerCategory, description: req.qty + "x " + req.itemName + " — " + room.name, supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null, paidFromDrawer: false, shiftId: state.activeShiftId, materialId: null, qty: null, unitCost: null, paymentSource: null });
        }
      } else {
        req.applyError = result.error;
      }
    }
    appendObject_("VoidRequests", req);
    logActivity_({
      actorUsername: body.username, actorRole: role,
      actionType: routeUnapproved ? "UNAPPROVED_VOID_ROUTED" : (approvingAdmin ? "UNDO_ACTION" : "VOID_REQUESTED"),
      location: room.name, shiftId: state.activeShiftId,
      description: req.qty + "x " + req.itemName + " voided (" + VOID_REASONS[body.reason].label + ") — " + req.status,
    });
    return { ok: true, request: req, state: withStockView_(getState_()) };
  },
  getVoidRequests(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("VoidRequests") };
  },
  approveVoid(body) {
    requireRole_(body.username, ["admin"]);
    const req = readObjects_("VoidRequests").find((r) => r.id === body.voidId);
    if (!req) return { ok: false, error: "Void request not found" };
    if (req.status === "approved") return { ok: true, state: withStockView_(getState_()) };
    const state = getState_();
    const batches = readObjects_("Batches");
    const result = applyVoid_(state, batches, req);
    if (!result.ok) {
      updateObjectById_("VoidRequests", req.id, { applyError: result.error });
      return { ok: false, error: result.error };
    }
    setState_(result.state);
    result.touchedBatchIds.forEach((id) => {
      const b = batches.find((x) => x.id === id);
      if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
    });
    (result.newBatches || []).forEach((b) => appendObject_("Batches", b));
    updateObjectById_("VoidRequests", req.id, { status: "approved", approvedBy: body.username, approvedAt: Date.now(), cogs: result.cogs, applied: true, applyError: null });
    const reasonCfg = VOID_REASONS[req.reason];
    if (reasonCfg && reasonCfg.deductsInventory && result.cogs > 0) {
      appendObject_("Ledger", { id: newId_("ledg"), ts: Date.now(), amount: result.cogs, direction: "outflow", type: "manualAdjustment", category: reasonCfg.ledgerCategory, description: req.qty + "x " + req.itemName + " — " + req.roomName, supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null, paidFromDrawer: false, shiftId: req.shiftId, materialId: null, qty: null, unitCost: null, paymentSource: null });
    }
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "VOID_APPROVED", location: req.roomName, shiftId: req.shiftId, description: "Approved void of " + req.qty + "x " + req.itemName, before: { status: "pending" }, after: { status: "approved", cogs: result.cogs } });
    return { ok: true, state: withStockView_(result.state) };
  },
  denyVoid(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("VoidRequests").find((r) => r.id === body.voidId);
    updateObjectById_("VoidRequests", body.voidId, { status: "denied", approvedBy: body.username, approvedAt: Date.now() });
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "VOID_DENIED", location: before ? before.roomName : "", shiftId: before ? before.shiftId : null, description: "Denied void request", before: { status: "pending" }, after: { status: "denied" } });
    return { ok: true };
  },
  reconcileUnapprovedVoid(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("VoidRequests").find((r) => r.id === body.voidId);
    if (!before) return { ok: false, error: "Void request not found" };
    if (before.status !== "unapproved") return { ok: false, error: "This request has already been reconciled" };
    const newStatus = body.decision === "flag_discrepancy" ? "discrepancy" : "approved";
    updateObjectById_("VoidRequests", body.voidId, { status: newStatus, approvedBy: body.username, approvedAt: Date.now() });
    logActivity_({
      actorUsername: body.username, actorRole: "admin",
      actionType: body.decision === "flag_discrepancy" ? "UNAPPROVED_VOID_FLAGGED" : "UNAPPROVED_VOID_RECONCILED",
      location: before.roomName, shiftId: before.shiftId,
      description: (body.decision === "flag_discrepancy" ? "Flagged: " : "Reconciled: ") + before.qty + "x " + before.itemName,
      before: { status: "unapproved" }, after: { status: newStatus, note: body.note || null },
    });
    return { ok: true };
  },

  // ---- Staff orders ----
  submitStaffOrder(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const batches = readObjects_("Batches");
    const result = bizSubmitStaffOrder_(getState_(), batches, body.staffId, body.staffName, body.items);
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(result.state) };
    setState_(result.state);
    result.touchedBatchIds.forEach((id) => {
      const b = batches.find((x) => x.id === id);
      if (b) updateObjectById_("Batches", id, { qtyRemaining: b.qtyRemaining });
    });
    result.staffOrder.processedBy = body.username;
    appendObject_("StaffOrders", { id: result.staffOrder.id, ts: result.staffOrder.ts, staffName: result.staffOrder.staffName, items: JSON.stringify(result.staffOrder.items), totalAmount: result.staffOrder.totalAmount, cogs: result.staffOrder.cogs, processedBy: body.username, shiftId: result.staffOrder.shiftId });
    appendObject_("Ledger", { id: newId_("ledg"), ts: result.staffOrder.ts, amount: result.staffOrder.totalAmount, direction: "outflow", type: "manualAdjustment", category: "Staff Consumption Expense", description: result.staffOrder.staffName + " — " + result.staffOrder.items.length + " item(s)", supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null, paidFromDrawer: false, shiftId: result.staffOrder.shiftId, materialId: null, qty: null, unitCost: null, paymentSource: null });
    logActivity_({ actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "STAFF_ORDER_LOGGED", description: "Staff order for " + result.staffOrder.staffName + " — " + result.staffOrder.totalAmount.toFixed(2) + " EGP", shiftId: result.staffOrder.shiftId });
    return { ok: true, staffOrder: result.staffOrder, state: withStockView_(result.state) };
  },
  getStaffOrders(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("StaffOrders").map((r) => { let items = []; try { items = JSON.parse(r.items || "[]"); } catch { items = []; } return Object.assign({}, r, { items }); }) };
  },

  // ---- Business day / shift extras ----
  forceEndShift(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    if (!state.activeShiftId) return { ok: true, state: withStockView_(state) };
    const shiftIdBefore = state.activeShiftId;
    const result = bizCloseActiveShift_(state, readSessions_(), readObjects_("Ledger"), readShifts_(), body.actualCash, true);
    setState_(result.state);
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "FORCE_END_SHIFT", shiftId: shiftIdBefore, description: "Admin force-closed shift " + shiftIdBefore });
    return { ok: true, state: withStockView_(result.state) };
  },
  closeBusinessDay(body) {
    requireRole_(body.username, ["admin"]);
    const state0 = getState_();
    const result = bizCloseBusinessDay_(state0, readSessions_(), readShifts_(), readObjects_("Ledger"), body.username);
    if (!result.ok) return { ok: false, error: result.error, state: withStockView_(state0) };
    updateObjectById_("BusinessDays", result.businessDayId, result.updates);
    result.state.businessDayId = null; // closed day must not keep collecting new shifts
    setState_(result.state);
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "BUSINESS_DAY_CLOSED",
      description: "Business day closed — " + result.totalRevenue.toFixed(2) + " EGP revenue, " + result.netProfit.toFixed(2) + " EGP net profit across " + result.shiftCount + " shift(s)",
    });
    return { ok: true, state: withStockView_(result.state) };
  },
  getBusinessDays(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readBusinessDays_() };
  },

  // ---- Suppliers / recurring expenses ----
  getSuppliers(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("Suppliers") };
  },
  addSupplier(body) {
    requireRole_(body.username, ["admin"]);
    const item = { id: newId_("sup"), name: body.name, contact: body.contact || "", category: body.category || "" };
    appendObject_("Suppliers", item);
    return { ok: true, item };
  },
  updateSupplier(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: updateObjectById_("Suppliers", body.id, body.patch) };
  },
  deleteSupplier(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: deleteObjectById_("Suppliers", body.id) };
  },
  getStaffMembers(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("StaffMembers") };
  },
  addStaffMember(body) {
    requireRole_(body.username, ["admin"]);
    const name = (body.name || "").trim();
    if (!name) return { ok: false, error: "Name is required." };
    const item = { id: newId_("stf"), name, active: true };
    appendObject_("StaffMembers", item);
    return { ok: true, item };
  },
  updateStaffMember(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: updateObjectById_("StaffMembers", body.id, body.patch) };
  },
  deleteStaffMember(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: deleteObjectById_("StaffMembers", body.id) };
  },
  getEventBookings(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    return { items: readObjects_("EventBookings").sort((a, b) => a.eventAt - b.eventAt) };
  },
  addEventBooking(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const customerName = (body.customerName || "").trim();
    if (!customerName) return { ok: false, error: "Customer name is required." };
    if (!body.eventAt) return { ok: false, error: "Event date and time are required." };
    const item = {
      id: newId_("evt"),
      customerName, phoneNumber: (body.phoneNumber || "").trim(),
      roomId: body.roomId || null, roomName: body.roomName || null,
      eventAt: Number(body.eventAt), eventEndAt: body.eventEndAt ? Number(body.eventEndAt) : null,
      packageType: body.packageType || null, guestCount: body.guestCount ? Number(body.guestCount) : null,
      totalPackagePrice: body.totalPackagePrice ? Number(body.totalPackagePrice) : null,
      depositAmount: Number(body.depositAmount) || 0,
      depositPaymentMethod: body.depositPaymentMethod || "cash",
      description: body.description || "", status: body.status || "confirmed",
      createdAt: Date.now(), createdBy: body.username,
    };
    appendObject_("EventBookings", item);
    logActivity_({
      actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_CREATED",
      description: body.username + " booked an event for " + customerName + " on " + new Date(item.eventAt).toLocaleString() +
        (item.roomName ? " in " + item.roomName : "") + (item.depositAmount > 0 ? " — " + item.depositAmount.toFixed(2) + " EGP deposit" : ""),
      after: item,
    });
    return { ok: true, item };
  },
  updateEventBooking(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const before = readObjects_("EventBookings").find((b) => b.id === body.id);
    if (!before) return { ok: false, error: "Booking not found." };
    const ok = updateObjectById_("EventBookings", body.id, body.patch);
    if (ok) {
      logActivity_({
        actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_UPDATED",
        description: body.username + " updated the booking for " + before.customerName +
          (body.patch && body.patch.status ? " — status set to " + body.patch.status : ""),
        before, after: Object.assign({}, before, body.patch),
      });
    }
    return { ok };
  },
  deleteEventBooking(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const before = readObjects_("EventBookings").find((b) => b.id === body.id);
    const ok = deleteObjectById_("EventBookings", body.id);
    if (ok && before) {
      logActivity_({
        actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "EVENT_BOOKING_DELETED",
        description: body.username + " deleted the booking for " + before.customerName + " (" + new Date(before.eventAt).toLocaleString() + ")",
        before,
      });
    }
    return { ok };
  },
  getRecurringExpenses(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("RecurringExpenses") };
  },
  addRecurringExpense(body) {
    requireRole_(body.username, ["admin"]);
    const item = { id: newId_("rec"), name: body.name, amount: body.amount || 0, active: body.active !== false };
    appendObject_("RecurringExpenses", item);
    return { ok: true, item };
  },
  updateRecurringExpense(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: updateObjectById_("RecurringExpenses", body.id, body.patch) };
  },
  deleteRecurringExpense(body) {
    requireRole_(body.username, ["admin"]);
    return { ok: deleteObjectById_("RecurringExpenses", body.id) };
  },
  // A genuine, dated ledger entry for an actually-paid fixed monthly
  // cost (rent, utilities, subscriptions) -- distinct from
  // RecurringExpenses above, which is just a static list of recurring
  // expense templates with no date, no logger, and no way to log an
  // individual month's actual payment. paidFromDrawer is explicitly
  // false and never settable by the caller: these are paid from owner
  // revenue, outside the daily cashier drawer entirely, and must never
  // affect a shift's Expected Cash or read as a drawer discrepancy —
  // that deduction at shift close already filters on paidFromDrawer,
  // so this is what keeps these two concepts structurally separate
  // rather than relying on every future caller remembering to exclude
  // this type by name.
  addFixedMonthlyCost(body) {
    requireRole_(body.username, ["admin"]);
    const description = (body.description || "").trim();
    if (!description) return { ok: false, error: "Expense description is required." };
    // Optional Inventory Sync: tying this monthly/fixed expense to an
    // actual stock purchase (e.g. a monthly bulk order of coffee beans
    // paid for as a lump-sum fixed cost rather than a normal Daily
    // Expense). Mirrors the Daily Expense material-purchase handler's
    // own Batches/RawMaterials write exactly (see submitPurchase/
    // handleSubmitPurchase_), so the stock level -- always DERIVED from
    // the sum of Batches.qtyPurchased, never a separate counter, see
    // server/lib/inventory.js/state.js -- updates immediately and the
    // purchase shows up in Inventory's own stock-movement views, the
    // same as any other purchase would. Mirrors Code.gs's
    // addFixedMonthlyCost exactly.
    let material = null;
    let qty = null;
    let unitCost = null;
    let amount;
    if (body.materialId) {
      material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
      if (!material) return { ok: false, error: "Material not found." };
      qty = Number(body.qty);
      unitCost = Number(body.unitCost);
      if (!(qty > 0)) return { ok: false, error: "Enter a valid quantity for the selected material." };
      if (!(unitCost > 0)) return { ok: false, error: "Enter a valid unit price for the selected material." };
      // The total is always qty * unit price when an item is tied in --
      // not a separately-entered amount -- so the ledger total and the
      // stock value booked in Batches can never disagree.
      amount = qty * unitCost;
    } else {
      if (!body.amount || Number(body.amount) <= 0) return { ok: false, error: "Amount must be greater than zero." };
      amount = Number(body.amount);
    }
    const ts = body.ts || Date.now();
    const item = {
      id: newId_("ledg"), ts, amount, direction: "outflow",
      // Deliberately still type "fixedMonthlyCost" regardless of the
      // optional inventory link -- this is what keeps it tagged as a
      // Monthly Expense in Reports' Monthly P&L.
      type: "fixedMonthlyCost", category: body.category || "Fixed Overhead",
      description: description + (body.notes ? " — " + body.notes : ""),
      supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: null,
      paidFromDrawer: false, shiftId: null,
      materialId: body.materialId || null, qty, unitCost,
      paymentSource: "owner_revenue",
    };
    appendObject_("Ledger", item);
    if (material) {
      appendObject_("Batches", {
        id: newId_("batch"), materialId: body.materialId, supplierId: null,
        qtyPurchased: qty, qtyRemaining: qty, unitCost, purchasedAt: ts,
        source: "monthly_stock_procurement", invoiceId: null, ledgerId: item.id,
      });
      // "Most Recent Purchase Unit Cost" replaces average-cost logic
      // everywhere else in this app.
      updateObjectById_("RawMaterials", body.materialId, { unitCost, lastPurchaseCost: unitCost });
    }
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_LOGGED",
      description: body.username + " logged a fixed monthly cost: " + description + " — " + amount.toFixed(2) + " EGP (owner revenue, outside drawer)"
        + (material ? " — " + qty + " " + material.unit + " of " + material.name + " added to stock" : ""),
      after: item,
    });
    return { ok: true, item };
  },
  updateFixedMonthlyCost(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("Ledger").find((l) => l.id === body.id && l.type === "fixedMonthlyCost");
    if (!before) return { ok: false, error: "Entry not found." };
    // paidFromDrawer, type, and paymentSource are never patchable here —
    // this action only ever edits the describable fields of an
    // existing fixed-cost entry, never what fundamentally classifies it.
    const safePatch = {};
    if (body.patch?.description !== undefined) safePatch.description = body.patch.description;
    if (body.patch?.amount !== undefined) safePatch.amount = Number(body.patch.amount);
    if (body.patch?.category !== undefined) safePatch.category = body.patch.category;
    if (body.patch?.ts !== undefined) safePatch.ts = Number(body.patch.ts);
    const ok = updateObjectById_("Ledger", body.id, safePatch);
    if (ok) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_UPDATED",
        description: body.username + " updated a fixed monthly cost entry",
        before, after: Object.assign({}, before, safePatch),
      });
    }
    return { ok };
  },
  deleteFixedMonthlyCost(body) {
    requireRole_(body.username, ["admin"]);
    const before = readObjects_("Ledger").find((l) => l.id === body.id && l.type === "fixedMonthlyCost");
    if (!before) return { ok: false, error: "Entry not found." };
    // Same safety rule as deleting a normal purchase (bizDeletePurchase_):
    // if this fixed cost's linked stock batch has already been touched
    // by a sale/waste/etc, deleting it would either leave stock silently
    // inflated (batch kept, ledger gone) or make the batch's own
    // qtyRemaining impossible to account for. Block it with a clear
    // message instead of guessing.
    const linkedBatch = findLinkedBatch(readObjects_, body.id);
    if (linkedBatch && !batchIsUntouched(linkedBatch)) {
      const used = Number(linkedBatch.qtyPurchased) - Number(linkedBatch.qtyRemaining);
      return { ok: false, error: "Can't delete — " + used + " of the " + linkedBatch.qtyPurchased + " added to stock has already been used in sales or waste. Nothing was changed." };
    }
    const ok = deleteObjectById_("Ledger", body.id);
    if (ok && linkedBatch) deleteObjectById_("Batches", linkedBatch.id);
    if (ok && before) {
      logActivity_({
        actorUsername: body.username, actorRole: "admin", actionType: "FIXED_MONTHLY_COST_DELETED",
        description: body.username + " deleted a fixed monthly cost entry: " + before.description + " — " + Number(before.amount).toFixed(2) + " EGP",
        before,
      });
    }
    return { ok };
  },

  // ---- Accounts ----
  getAccounts(body) {
    requireRole_(body.username, ["admin"]);
    return { accounts: getAccounts_() };
  },
  // Step-up re-authentication: creating a login (especially another
  // admin's) is sensitive enough that an already-open session isn't
  // enough on its own -- the acting admin must re-enter THEIR OWN
  // current password right now, verified fresh against the Accounts
  // table (same login_ check as signing in), before the INSERT runs.
  // Deliberately pinned to body.username (whoever requireRole_ already
  // confirmed is the acting admin) rather than an arbitrary admin
  // username, unlike the generic verifyAdminAuth manager-key override.
  addAccount(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.adminPassword);
    if (!auth.ok || auth.role !== "admin") {
      logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "LOGIN_FAILED", description: "Failed password re-confirmation before creating account '" + body.newUsername + "'" });
      return { ok: false, error: "كلمة السر غير صحيحة" };
    }
    const result = addAccount_(body.newUsername, body.newPassword, body.newRole);
    if (result.ok) logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "ACCOUNT_CREATED", description: "Created account '" + body.newUsername + "' with role " + body.newRole, after: { username: body.newUsername, role: body.newRole } });
    return result;
  },
  updateAccount(body) {
    requireRole_(body.username, ["admin"]);
    return updateAccount_(body.originalUsername, body.patch || {});
  },
  deleteAccount(body) {
    requireRole_(body.username, ["admin"]);
    return deleteAccount_(body.targetUsername);
  },

  // ---- Activity log ----
  getActivityLogs(body) {
    requireRole_(body.username, ["admin"]);
    return { items: readObjects_("ActivityLogs").sort((a, b) => b.ts - a.ts) };
  },

  // ---- Misc config ----
  setFraudThreshold(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    state.fraudThresholdPercent = Number(body.percent) || 0;
    setState_(state);
    return { state: withStockView_(state) };
  },
  setActualCash(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state = getState_();
    state.actualCashInput = body.amount;
    setState_(state);
    return { state: withStockView_(state) };
  },

  setAbsoluteStock(body) {
    requireRole_(body.username, ["admin"]);
    const material = readObjects_("RawMaterials").find((m) => m.id === body.materialId);
    if (!material) return { ok: false, error: "Material not found" };
    const target = Number(body.targetQty);
    if (isNaN(target) || target < 0) return { ok: false, error: "Enter a valid quantity" };

    // Same fix as the cloud version: compute the delta HERE, against the
    // live remaining at this exact moment — never trust a delta the
    // client pre-computed, since that goes stale the instant real
    // consumption happens between opening the Edit modal and saving.
    const batches = readObjects_("Batches");
    const before = batches.filter((b) => b.materialId === body.materialId).reduce((a, b) => a + Number(b.qtyRemaining), 0);
    const delta = Math.round((target - before) * 1e6) / 1e6;
    let after = before;
    if (delta !== 0) {
      const result = adjustStock_(body.materialId, delta, "correction", body.note || "", body.username);
      after = result.after;
    }
    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "STOCK_ADJUSTED",
      description: material.name + ": Actual Stock set to " + target + " " + material.unit +
        " (system showed " + before + " " + material.unit + ") — " +
        (delta < 0 ? "DEFICIT of " + Math.abs(delta) : delta > 0 ? "SURPLUS of " + delta : "no variance") + " " + material.unit +
        (body.note ? " — " + body.note : ""),
      before: { remaining: before }, after: { remaining: after, delta },
    });
    return { ok: true, before, after, delta, state: withStockView_(getState_()) };
  },

  nextKotNumber(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    if (!body.shiftId) return { ok: false, error: "No active shift" };
    const shift = readShifts_().find((s) => s.id === body.shiftId);
    if (!shift) return { ok: false, error: "Shift not found" };
    const next = (Number(shift.kotCounter) || 0) + 1;
    updateObjectById_("Shifts", body.shiftId, { kotCounter: next });
    return { ok: true, number: next };
  },

  verifyAdminAuth(body) {
    const result = login_(body.adminUsername, body.adminPassword);
    const ok = result.ok && result.role === "admin";
    if (!ok) {
      logActivity_({ actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "LOGIN_FAILED", description: "Failed on-the-spot admin authorization attempt (target: '" + (body.adminUsername || "") + "')" });
    }
    return { ok, adminUsername: ok ? result.username : null };
  },

  logRecurringExpensePayment(body) {
    requireRole_(body.username, ["admin"]);
    const entry = {
      id: newId_("ledg"), ts: Date.now(), amount: body.amount, direction: "outflow",
      type: "recurringExpense", category: body.name || "Recurring Expense", description: body.description || "",
      supplierId: null, staffUsername: body.username, status: "approved", receiptUrl: body.receiptUrl || null,
      paidFromDrawer: false, shiftId: null, materialId: null, qty: null, unitCost: null, paymentSource: null,
    };
    appendObject_("Ledger", entry);
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "RECURRING_EXPENSE_PAID", description: "Logged payment of " + body.amount + " EGP for '" + body.name + "'", after: { name: body.name, amount: body.amount } });
    return { ok: true, entry };
  },

  logSplitInterfaceOpened(body) {
    requireRole_(body.username, ["admin", "cashier"]);
    const state0 = getState_();
    const source = state0.rooms.find((r) => r.id === body.roomId);
    logActivity_({ actorUsername: body.username, actorRole: roleForUsername_(body.username), actionType: "SPLIT_INTERFACE_OPENED", location: source ? source.name : body.roomId, shiftId: state0.activeShiftId, description: "Split interface opened for " + (source ? source.name : body.roomId) });
    return { ok: true };
  },

  setGeofenceConfig(body) {
    requireRole_(body.username, ["admin"]);
    const state = getState_();
    const before = { enabled: state.geofenceEnabled, lat: state.cafeLat, lng: state.cafeLng, radiusMeters: state.geofenceRadiusMeters };
    state.geofenceEnabled = !!body.enabled;
    state.cafeLat = Number(body.lat) || 0;
    state.cafeLng = Number(body.lng) || 0;
    state.geofenceRadiusMeters = Number(body.radiusMeters) || 50;
    setState_(state);
    logActivity_({ actorUsername: body.username, actorRole: "admin", actionType: "GEOFENCE_CONFIG_CHANGED", description: "Geofence config updated — enabled=" + state.geofenceEnabled, before, after: { enabled: state.geofenceEnabled, lat: state.cafeLat, lng: state.cafeLng, radiusMeters: state.geofenceRadiusMeters } });
    return { state: withStockView_(state) };
  },

  resetForProduction(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };

    // Transactional / test data — WIPED. Configuration (RawMaterials,
    // Suppliers, RecurringExpenses, Accounts) is never touched here.
    ["Sessions", "Shifts", "VoidRequests", "Ledger", "ActivityLogs", "StaffOrders", "StaffAllowanceUsage", "EventBookings", "RestockLog", "Batches", "BusinessDays", "DailyReconciliations"]
      .forEach((table) => db.exec(`DELETE FROM ${table}`));

    const state = getState_();
    state.rooms = state.rooms.map((r) => Object.assign({}, r, {
      status: "available", startedAt: null, orders: [],
      isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
      hourlyRate: 0, rateMode: null, splitInvoiceNumber: null, transferredFrom: null,
    }));
    state.activeShiftId = null;
    state.businessDayId = null;
    state.actualCashInput = 0;
    state.activity = [];
    state.cashRecords = [];
    setState_(state);

    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " performed a Go-Live Production Reset (local server) — all test orders, shifts, transactions, and financial history were permanently deleted. Menu, room configuration, and employee accounts were preserved.",
    });
    return { ok: true, state: withStockView_(state) };
  },
  resetKeepingInventoryAndLedger(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };

    // Genuinely test/transactional data only — WIPED. RawMaterials,
    // Batches, Suppliers, Ledger (both Expenses and Procurements),
    // PurchaseInvoices/Items, SupplierPayments, RecurringExpenses, and
    // Accounts are all deliberately left untouched, unlike Production
    // Reset which wipes Ledger/Batches entirely.
    ["Sessions", "Shifts", "VoidRequests", "ActivityLogs", "StaffOrders", "StaffAllowanceUsage", "EventBookings", "RestockLog", "BusinessDays", "WasteInvoices", "InventorySnapshots", "DailyReconciliations"]
      .forEach((table) => db.exec(`DELETE FROM ${table}`));

    const state = getState_();
    state.rooms = state.rooms.map((r) => Object.assign({}, r, {
      status: "available", startedAt: null, orders: [],
      isPaused: false, pausedAt: null, pausedDurationSec: 0, timeAdjustmentSec: 0,
      hourlyRate: 0, rateMode: null, splitInvoiceNumber: null, transferredFrom: null,
    }));
    state.activeShiftId = null;
    state.businessDayId = null;
    state.actualCashInput = 0;
    state.activity = [];
    state.cashRecords = [];
    setState_(state);

    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " reset test sessions/shifts/orders while keeping the current inventory, procurements, expenses, and suppliers intact.",
    });
    return { ok: true, state: withStockView_(state) };
  },

  // Fresh start from a cutoff. Deletes ONLY historical operational + financial
  // records created BEFORE the cutoff (default: 1 Dec 2026, 08:00 Cairo = the
  // business-day start) — orders, shifts, business days, expenses/ledger,
  // procurement invoices & payments, restock/waste logs, voids, audit trail.
  // Everything on/after the cutoff is kept as-is, as are the order counter
  // (so December numbering simply continues), live rooms/tables, the open
  // shift, stock quantities (RawMaterials + Batches), menu/recipes/prices,
  // rooms setup, users, suppliers, recurring-expense templates, staff list and
  // event bookings. Returns a backup of exactly what was deleted so the
  // browser can save it BEFORE the owner sees "done".
  freshDayOneReset(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — nothing was deleted." };
    if (String(body.confirmText || "").trim().toUpperCase() !== "START FRESH") return { ok: false, error: "Type START FRESH exactly to confirm." };

    // 1 Dec 2026 08:00 in Cairo (UTC+2 in December, no DST) = 06:00 UTC.
    const CUTOFF = Date.UTC(2026, 11, 1, 6, 0, 0);
    const stateBefore = getState_();
    const isOld = (t) => t !== null && t !== undefined && t !== "" && Number(t) < CUTOFF;

    const keepIds = {};
    const plan = [];   // [table, rowsToDelete[]]
    const summary = {};
    const rowsOf = {};
    const add = (table, shouldDelete) => {
      const rows = readObjects_(table);
      rowsOf[table] = rows;
      const del = rows.filter(shouldDelete);
      plan.push([table, del]);
      summary[table] = { deleted: del.length, kept: rows.length - del.length };
      return rows.filter((r) => !del.includes(r));
    };
    const keptShifts = add("Shifts", (r) => isOld(r.openedAt) && r.id !== stateBefore.activeShiftId);
    const keptShiftIds = new Set(keptShifts.map((r) => r.id));
    add("BusinessDays", (r) => isOld(r.openedAt) && r.id !== stateBefore.businessDayId);
    add("Sessions", (r) => isOld(r.endedAt));
    add("DailyReconciliations", (r) => isOld(r.recordedAt));
    add("VoidRequests", (r) => isOld(r.ts));
    add("ActivityLogs", (r) => isOld(r.ts));
    add("Ledger", (r) => isOld(r.ts));
    add("StaffOrders", (r) => isOld(r.ts));
    add("StaffAllowanceUsage", (r) => r.shiftId && !keptShiftIds.has(r.shiftId));
    add("RestockLog", (r) => isOld(r.ts));
    add("WasteInvoices", (r) => isOld(r.ts));
    add("InventorySnapshots", (r) => isOld(r.archivedAt));
    const keptInvoices = add("PurchaseInvoices", (r) => isOld(r.createdAt !== null && r.createdAt !== undefined ? r.createdAt : r.invoiceDate));
    const keptInvoiceIds = new Set(keptInvoices.map((r) => r.id));
    add("PurchaseInvoiceItems", (r) => r.invoiceId && !keptInvoiceIds.has(r.invoiceId));
    add("SupplierPayments", (r) => isOld(r.ts));

    const backup = { kind: "glitch-fresh-start-backup", cutoffAt: CUTOFF, createdAt: Date.now(), createdBy: body.username, tables: {}, appStateBefore: stateBefore };
    plan.forEach(([table, del]) => { backup.tables[table] = del; });

    db.exec("BEGIN");
    try {
      plan.forEach(([table, del]) => {
        const stmt = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
        del.forEach((r) => stmt.run(r.id));
      });
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }

    // Live state is left exactly as it is (rooms, open shift, order counter),
    // except the old entries in its own activity / cash feeds.
    const state = getState_();
    state.activity = (state.activity || []).filter((x) => !isOld(x && x.ts));
    state.cashRecords = (state.cashRecords || []).filter((x) => !isOld(x && x.ts));
    setState_(state);

    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " cleared all history before 1 Dec 2026 08:00 (Fresh Start) — records from that moment on, stock, menu, rooms and accounts were kept.",
    });
    return { ok: true, state: withStockView_(getState_()), backup, summary };
  },

  resetInventory(body) {
    requireRole_(body.username, ["admin"]);
    const auth = login_(body.username, body.password);
    if (!auth.ok || auth.role !== "admin") return { ok: false, error: "Password incorrect — reset cancelled. Nothing was deleted." };

    // Wipes the ENTIRE stock system for a genuinely clean slate.
    // Deliberately separate from Production Reset, which preserves
    // RawMaterials/Batches as configuration. Destructive to menu item
    // recipes too — ingredients will point at materials that no longer
    // exist until rebuilt against the new material list.
    ["RawMaterials", "Batches", "RestockLog", "WasteInvoices"].forEach((table) => db.exec(`DELETE FROM ${table}`));

    logActivity_({
      actorUsername: body.username, actorRole: "admin", actionType: "PRODUCTION_RESET",
      description: body.username + " reset the entire Stock Inventory system (local server) — every raw material, batch, restock log, and waste invoice was permanently deleted. Menu item recipes now reference materials that no longer exist until rebuilt against the new material list.",
    });
    return { ok: true, state: withStockView_(getState_()) };
  },
});


app.post("/", (req, res) => {
  const body = req.body || {};
  if (body.secret !== SHARED_SECRET) {
    res.status(403).json({ error: "forbidden — secret mismatch" });
    return;
  }
  const handler = handlers[body.action];
  if (!handler) {
    res.status(200).json({ error: "Action '" + body.action + "' is not implemented in the local server yet." });
    return;
  }
  try {
    callerRole_ = body.username ? roleForUsername_(body.username) : null;
    const result = handler(body);
    res.status(200).json(result);
  } catch (err) {
    res.status(200).json({ error: String(err && err.message ? err.message : err) });
  }
});

app.get("/health", (req, res) => res.json({ ok: true, actionsImplemented: Object.keys(handlers).length }));
app.get("/sync-status", (req, res) => res.json(getLastSyncStatus()));

app.listen(PORT, "0.0.0.0", () => {
  console.log("GLITCH local server listening on http://0.0.0.0:" + PORT);
  console.log("Actions implemented so far: " + Object.keys(handlers).join(", "));
  scheduleBackups();
  console.log("Automatic backups: one now, then every 24h, kept in " + BACKUP_DIR);
  scheduleCloudSync(buildExportSnapshot_);
});
