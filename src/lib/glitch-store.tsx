import { createContext, useContext, useEffect, useState, useCallback, useRef, type ReactNode } from "react";
import type {
  Role,
  PublicAccount,
  StockItem,
  MenuItem,
  Room,
  Session,
  AppState,
  Shift,
  DailyReconciliation,
  SupplierLedgerEntry,
  PaymentMethod,
  RawMaterial,
  Supplier,
  RecurringExpense,
  LedgerEntry,
  VoidRequest,
  VoidReason,
  AuditLogEntry,
  StaffOrder,
  StaffMember,
  EventBooking,
  EventBookingStatus,
  EventDepositPaymentMethod,
  StaffAllowanceUsage,
  RestockLogEntry,
  PaymentSource,
  BusinessDay,
  WasteInvoice,
  WasteInvoiceReason,
  InventorySnapshot,
} from "./types";
import { loginFn, logoutFn, sessionFn } from "@/backend/auth";
import { getAccountsFn, addAccountFn, updateAccountFn, deleteAccountFn } from "@/backend/accounts";
import {
  getStateFn,
  startRoomFn,
  endRoomFn,
  logWasteMarketingFn,
  nextKotNumberFn,
  extendRoomTimeFn,
  switchRateModeFn,
  transferOrderItemFn,
  reopenSessionFn, moveSessionToShiftFn,
  recalculateClosedShiftFn,
  saveDailyReconciliationFn,
  getDailyReconciliationHistoryFn,
  pauseRoomFn,
  resumeRoomFn,
  addOrderFn,
  setOrderLineQtyFn,
  setOrderLineNoteFn,
  markOrdersPrintedToKitchenFn,
  setRoomRateFn,
  renameRoomFn,
  addOwnerTableFn,
  deleteOwnerTableFn,
  setRoomAvatarFn,
  addMenuItemFn,
  updateMenuItemFn,
  deleteMenuItemFn,
  setActualCashFn,
  openShiftFn,
  attachOrphanedToShiftFn,
  endShiftFn,
  forceEndShiftFn,
  closeBusinessDayFn,
  resetForProductionFn,
  resetKeepingInventoryAndLedgerFn,
  resetInventoryFn,
  freshDayOneResetFn,
  rolloverInventoryFn,
  getInventorySnapshotsFn,
  getInventorySnapshotMonthsFn,
  getBusinessDaysFn,
  transferZoneFn,
  logSplitInterfaceOpenedFn,
  splitBillFn,
} from "@/backend/state";
import {
  getRawMaterialsFn, addRawMaterialFn, bulkAddRawMaterialsFn, updateRawMaterialFn, deleteRawMaterialFn, adjustStockFn, setAbsoluteStockFn,
  restockMaterialFn, getRestockLogFn, setActualStockFn, realignStockFn, getStockTraceFn, submitWasteInvoiceFn, getWasteInvoicesFn,
  resetMenuAndRecipesFn,
  getSuppliersFn, addSupplierFn, updateSupplierFn, deleteSupplierFn,
  getRecurringExpensesFn, addRecurringExpenseFn, updateRecurringExpenseFn, deleteRecurringExpenseFn,
  logRecurringExpensePaymentFn,
  submitPurchaseFn,
  submitExpenseFn, submitBackdatedExpenseFn, editExpenseFn, deleteExpenseFn, backfillExpenseDatesFn, resyncSupplierPaymentExpensesFn, getUnpaidExpensesFn, settleExpenseFn,
  submitPurchaseInvoiceFn, recordSupplierPaymentFn, recordStaffAdvanceFn, getSupplierBalancesFn, getSupplierLedgerFn,
  deletePurchaseFn, updatePurchaseFn, deleteSupplierInvoiceFn, forceDeleteSupplierInvoiceFn, clearExpensesLedgerFn, addFixedMonthlyCostFn, updateFixedMonthlyCostFn, deleteFixedMonthlyCostFn, updateSupplierInvoiceFn, deleteSupplierPaymentFn, migrateToCloudFn,
  getLedgerFn, getShiftExpensesFn, getPendingApprovalsFn, approvePurchaseFn, rejectPurchaseFn,
} from "@/backend/finance";
import type { StockTrace } from "@/backend/finance";
import {
  requestVoidFn, getVoidRequestsFn, approveVoidFn, denyVoidFn, setFraudThresholdFn, setGeofenceConfigFn, verifyAdminAuthFn, reconcileUnapprovedVoidFn,
} from "@/backend/void";
import { getActivityLogsFn } from "@/backend/audit";
import { submitStaffOrderFn, getStaffOrdersFn, endRoomAsStaffOrderFn, getStaffMembersFn, addStaffMemberFn, updateStaffMemberFn, deleteStaffMemberFn } from "@/backend/staffOrders";
import { getEventBookingsFn, addEventBookingFn, updateEventBookingFn, deleteEventBookingFn } from "@/backend/bookings";

export type {
  Role, StockItem, MenuItem, Room, Session, AppState, Shift, DailyReconciliation, PaymentMethod,
  RawMaterial, Supplier, RecurringExpense, LedgerEntry, VoidRequest, VoidReason, AuditLogEntry, AuditRiskLevel,
  MenuCategory, StockAdjustmentReason, StaffOrder, StaffMember, EventBooking, EventBookingStatus, EventDepositPaymentMethod, StaffAllowanceUsage, RestockLogEntry, BusinessDay, PaymentSource, WasteMarketingReason,
  WasteInvoice, WasteInvoiceReason, InventorySnapshot, SupplierLedgerEntry,
} from "./types";
export { VOID_REASON_LABELS, WASTE_MARKETING_REASON_LABELS, WASTE_INVOICE_REASON_LABELS, MENU_CATEGORIES, EVENT_BOOKING_STATUSES, STOCK_AUDIT_VARIANCE_REASON_LABELS, MODIFIER_GROUPS } from "./types";
export type { StockAuditVarianceReason, ModifierGroup } from "./types";
export type CurrentUser = { username: string; role: Role };

interface State extends AppState {
  currentUser: CurrentUser | null;
  accounts: PublicAccount[];
  materials: RawMaterial[];
  suppliers: Supplier[];
  recurringExpenses: RecurringExpense[];
  ledger: LedgerEntry[];
  // Cashier-visible breakdown of the active shift's own approved
  // drawer expenses (see getShiftExpensesFn) — unlike `ledger` above,
  // this is populated for every role, not just admin, and is always
  // scoped to state.activeShiftId by the backend itself.
  shiftExpenses: LedgerEntry[];
  pendingApprovals: LedgerEntry[];
  voidRequests: VoidRequest[];
  activityLogs: AuditLogEntry[];
  staffOrders: StaffOrder[];
  staffMembers: StaffMember[];
  eventBookings: EventBooking[];
  restockLog: RestockLogEntry[];
}

const emptyAppState: AppState = {
  rooms: [],
  stock: [],
  menu: [],
  sessions: [],
  activity: [],
  cashRecords: [],
  actualCashInput: 0,
  shifts: [],
  activeShiftId: null,
  businessDayId: null,
  businessDays: [],
  orderCounter: 0,
  fraudThresholdPercent: 2,
  geofenceEnabled: false,
  cafeLat: 0,
  cafeLng: 0,
  geofenceRadiusMeters: 50,
  pendingVoidCountForActiveShift: 0,
  staffAllowanceUsage: [],
};

interface StoreContextValue {
  state: State;
  ready: boolean;
  connectionStatus: "synced" | "syncing" | "offline";
  lastSyncedAt: number | null;
  login: (u: string, p: string) => Promise<boolean>;
  logout: () => Promise<void>;
  // Set when a CASHIER closes their shift: carries that shift's own Z-report
  // data so the handover screen can show it. Cleared on sign-out.
  handover: { shift: Shift; sessions: Session[]; ledger: LedgerEntry[] } | null;
  // adminPassword is the currently logged-in admin's own password,
  // re-confirmed on the spot before the account is created -- see
  // addAccountFn/addAccount_ for why.
  addAccount: (a: { username: string; password: string; role: Role; adminPassword: string }) => Promise<{ ok: boolean; error?: string }>;
  updateAccount: (
    originalUsername: string,
    patch: { username?: string; password?: string; role?: Role },
  ) => Promise<{ ok: boolean; error?: string }>;
  deleteAccount: (username: string) => Promise<void>;
  setRoomRate: (roomId: string, singleRate: number, multiRate: number) => Promise<void>;
  renameRoom: (roomId: string, name: string) => Promise<{ ok: boolean; error?: string }>;
  addOwnerTable: (name?: string) => Promise<{ ok: boolean; error?: string; room?: Room }>;
  deleteOwnerTable: (roomId: string) => Promise<{ ok: boolean; error?: string }>;
  setRoomAvatar: (roomId: string, avatarDataUrl: string) => Promise<{ ok: boolean; error?: string }>;
  startRoom: (roomId: string, rateMode?: "single" | "multi", opts?: { birthday?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  endRoom: (roomId: string, splitBill: boolean, paymentMethod: PaymentMethod, cashAmount?: number, secondaryAmount?: number, frozenAt?: number, discount?: { timeDiscountType?: "fixed" | "percent"; timeDiscountValue?: number; ordersDiscountType?: "fixed" | "percent"; ordersDiscountValue?: number }, timeSplitOverride?: { singleHours: number; singleMinutes: number; multiHours: number; multiMinutes: number }) => Promise<{ session: Session | null; error?: string }>;
  pauseRoom: (roomId: string) => Promise<{ ok: boolean; error?: string }>;
  logWasteMarketing: (roomId: string, reason: string, note?: string) => Promise<{ ok: boolean; error?: string }>;
  nextKotNumber: () => Promise<{ ok: boolean; error?: string; number?: number }>;
  extendRoomTime: (roomId: string, deltaSec: number) => Promise<{ ok: boolean; error?: string }>;
  switchRateMode: (roomId: string, newMode: "single" | "multi") => Promise<{ ok: boolean; error?: string }>;
  transferOrderItem: (sourceRoomId: string, targetRoomId: string, menuItemId: string, qty: number) => Promise<{ ok: boolean; error?: string }>;
  reopenSession: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  // Admin-only: re-assign an already-closed order/check to a different
  // shift (and therefore business day). Recalculates both the source and
  // target shift's expected cash/discrepancy if either is already closed.
  moveSessionToShift: (sessionId: string, targetShiftId: string) => Promise<{ ok: boolean; error?: string }>;
  recalculateClosedShift: (shiftId: string, confirmText: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  saveDailyReconciliation: (actualCash: number, instapayTotal: number, visaTotal: number) => Promise<{ ok: boolean; error?: string; record?: DailyReconciliation }>;
  getDailyReconciliationHistory: () => Promise<DailyReconciliation[]>;
  resumeRoom: (roomId: string) => Promise<{ ok: boolean; error?: string }>;
  addOrder: (roomId: string, menuItemId: string, qty: number, modifiers?: string[]) => Promise<{ ok: boolean; error?: string }>;
  setOrderLineQty: (roomId: string, menuItemId: string, qty: number) => Promise<{ ok: boolean; error?: string }>;
  setOrderLineNote: (roomId: string, menuItemId: string, notes: string) => Promise<{ ok: boolean; error?: string }>;
  markOrdersPrintedToKitchen: (roomId: string, menuItemIds: string[]) => Promise<{ ok: boolean; error?: string }>;
  removeOrderLine: (roomId: string, menuItemId: string) => Promise<{ ok: boolean; error?: string }>;
  addMenuItem: (m: MenuItem) => Promise<void>;
  updateMenuItem: (id: string, patch: Partial<MenuItem>) => Promise<void>;
  deleteMenuItem: (id: string) => Promise<void>;
  setActualCash: (n: number) => Promise<void>;
  canFulfill: (menuItemId: string, qty: number) => boolean;
  computeElapsed: (room: Room, asOf?: number) => number;
  isPending: (key: string) => boolean;
  activeShift: Shift | null;
  openShift: (openingBalance: number, coords: { lat: number; lng: number } | null) => Promise<{ ok: boolean; error?: string; orphaned?: { count: number; sessionsCount: number; expensesCount: number; total: number } | null }>;
  attachOrphanedToShift: () => Promise<{ ok: boolean; error?: string; count?: number; total?: number }>;
  endShift: (actualCash: number, coords: { lat: number; lng: number } | null) => Promise<{ ok: boolean; error?: string; closedShift?: Shift; zReport?: { shift: Shift; sessions: Session[]; ledger: LedgerEntry[] } | null }>;
  forceEndShift: (actualCash?: number) => Promise<void>;
  closeBusinessDay: () => Promise<{ ok: boolean; error?: string }>;
  resetForProduction: (password: string) => Promise<{ ok: boolean; error?: string }>;
  resetKeepingInventoryAndLedger: (password: string) => Promise<{ ok: boolean; error?: string }>;
  resetInventory: (password: string) => Promise<{ ok: boolean; error?: string }>;
  freshDayOneReset: (password: string, confirmText: string) => Promise<{ ok: boolean; error?: string; backup?: Record<string, any>; summary?: Record<string, { deleted: number; kept: number }> }>;
  rolloverInventory: () => Promise<{ ok: boolean; error?: string; count?: number; month?: string }>;
  inventorySnapshotMonths: string[];
  refreshInventorySnapshotMonths: () => Promise<void>;
  getInventorySnapshotsForMonth: (month: string) => Promise<InventorySnapshot[]>;
  setFraudThreshold: (percent: number) => Promise<void>;
  setGeofenceConfig: (cfg: { enabled: boolean; lat: number; lng: number; radiusMeters: number }) => Promise<void>;

  // Raw materials / suppliers / recurring expense templates [admin CRUD]
  addRawMaterial: (m: { name: string; unit: string; minStockAlert: number; unitCost?: number; openingStock?: number; category?: string; storageLocation?: string }) => Promise<void>;
  bulkAddRawMaterials: (rows: { name: string; unit: string; openingStock?: number; unitCost?: number; minStockAlert?: number; category?: string }[]) => Promise<{ ok: boolean; added: number; skipped: string[] }>;
  adjustStock: (materialId: string, deltaQty: number, reason: "waste" | "correction" | "opening_balance", note?: string) => Promise<{ ok: boolean; error?: string }>;
  setAbsoluteStock: (materialId: string, targetQty: number, note?: string) => Promise<{ ok: boolean; error?: string; before?: number; after?: number; delta?: number }>;
  restockMaterial: (materialId: string, qtyAdded: number, unitCost?: number) => Promise<{ ok: boolean; error?: string }>;
  setActualStock: (materialId: string, actualStock: number, reason?: string) => Promise<{ ok: boolean; error?: string; variance?: number }>;
  realignStock: (counts: { materialId: string; actualStock: number }[], note?: string) => Promise<{ ok: boolean; error?: string; adjusted?: number }>;
  getStockTrace: (materialId: string) => Promise<StockTrace>;
  refreshRestockLog: () => Promise<void>;
  submitWasteInvoice: (materialId: string, wastedQty: number, reason: WasteInvoiceReason, note?: string) => Promise<{ ok: boolean; error?: string; invoice?: WasteInvoice }>;
  wasteInvoices: WasteInvoice[];
  refreshWasteInvoices: () => Promise<void>;
  resetMenuAndRecipes: (password: string) => Promise<{ ok: boolean; error?: string; materialsCreated: number; itemsCreated: number; unresolved: string[] }>;
  updateRawMaterial: (id: string, patch: Partial<RawMaterial>) => Promise<{ ok: boolean; error?: string }>;
  deleteRawMaterial: (id: string) => Promise<void>;
  addSupplier: (s: { name: string; contact: string; category: string }) => Promise<void>;
  updateSupplier: (id: string, patch: Partial<Supplier>) => Promise<void>;
  deleteSupplier: (id: string) => Promise<void>;
  addRecurringExpense: (e: { name: string; amount: number; active: boolean }) => Promise<void>;
  updateRecurringExpense: (id: string, patch: Partial<RecurringExpense>) => Promise<void>;
  deleteRecurringExpense: (id: string) => Promise<void>;
  logRecurringExpensePayment: (e: { name: string; amount: number; description?: string }) => Promise<void>;

  // Procurement — photo mandatory; cashier submissions are pending until admin approves.
  submitPurchase: (p: {
    purchaseType: "stockedBatch" | "dailyFresh" | "midShiftPurchase";
    materialId: string;
    qty: number;
    unitCost: number;
    supplierId?: string;
    category?: string;
    description?: string;
    paymentStatus: "paid" | "unpaid";
    paymentSource?: PaymentSource;
    // خيارات طريقة الخصم — only meaningful alongside out_of_pocket (a
    // monthly_payment source is always monthly scope on its own, no
    // toggle needed); see EXPENSE_SCOPE_OPTIONS in Procurement.tsx.
    expenseScope?: "daily_shift" | "monthly";
    receiptFile?: File | null;
    targetShiftId?: string;
  }) => Promise<{ ok: boolean; error?: string; status?: string }>;
  submitExpense: (p: {
    itemName: string;
    category?: string;
    amount: number;
    notes?: string;
    supplierId?: string;
    paymentStatus: "paid" | "unpaid";
    paymentSource?: PaymentSource;
    receiptFile?: File | null;
    // Optional Inventory Sync — see submitExpenseFn in finance.ts.
    materialId?: string;
    qty?: number;
    unitCost?: number;
  }) => Promise<{ ok: boolean; error?: string; status?: string }>;
  // Admin-only: backdate an expense into an already-closed shift, recalculating
  // that shift's expected cash/discrepancy and logging a red-risk audit entry.
  submitBackdatedExpense: (p: {
    itemName: string;
    category?: string;
    amount: number;
    notes?: string;
    supplierId?: string;
    paymentStatus: "paid" | "unpaid";
    paymentSource?: PaymentSource;
    targetShiftId: string;
    receiptFile?: File | null;
    // Optional Inventory Sync — see submitBackdatedExpenseFn in finance.ts.
    materialId?: string;
    qty?: number;
    unitCost?: number;
  }) => Promise<{ ok: boolean; error?: string }>;
  // Admin-only: edit or delete an already-recorded expense (normal or
  // backdated) from Reports.tsx's Expenses History table. Recalculates
  // the owning shift's expected cash/discrepancy if it's already closed.
  editExpense: (id: string, patch: { amount?: number; category?: string; description?: string; paymentSource?: PaymentSource; expenseDate?: string }) => Promise<{ ok: boolean; error?: string }>;
  deleteExpense: (id: string) => Promise<{ ok: boolean; error?: string }>;
  // Admin-only, password-confirmed data repair: re-derives expenseDate
  // for existing Ledger entries in a date range using the same
  // Cairo-timezone logic every new expense gets at creation. For fixing
  // historical entries logged before that fix shipped (e.g. a month-end
  // boundary misfile) — never touches new submissions.
  backfillExpenseDates: (
    fromDate: string, toDate: string, confirmText: string, password: string,
  ) => Promise<{ ok: boolean; error?: string; count?: number; corrections?: { id: string; description: string; amount: number; shiftId: string | null; from: string | null; to: string }[] }>;
  unpaidExpenses: LedgerEntry[];
  refreshUnpaidExpenses: () => Promise<void>;
  settleExpense: (ledgerId: string, paymentSource: PaymentSource) => Promise<{ ok: boolean; error?: string }>;
  submitPurchaseInvoice: (p: {
    supplierId: string;
    supplierName: string;
    // Plain "YYYY-MM-DD" (preferred — anchored at Cairo noon server-side)
    // or a legacy numeric epoch ms, for backward compatibility.
    invoiceDate?: string | number;
    paymentType: "cash" | "deferred";
    paymentSource?: PaymentSource;
    // A tracked item carries materialId (and updates stock); a
    // non-tracked ("Custom Expense / بند غير مخزني") item carries
    // itemName instead and never touches Batches/RawMaterials.
    items: ({ materialId: string; itemName?: never; qty: number; unitPrice: number } | { materialId?: never; itemName: string; qty: number; unitPrice: number })[];
  }) => Promise<{ ok: boolean; error?: string; invoiceId?: string; totalAmount?: number; itemCount?: number }>;
  recordSupplierPayment: (p: {
    supplierId: string;
    amount: number;
    paymentSource: PaymentSource;
    // خصم من إيراد اليوم (شيفت حالي) vs خصم من إيراد/أرباح الشهر
    expenseScope: "daily_shift" | "monthly";
    note?: string;
    // Optional — a specific outstanding deferred invoice this payment
    // is settling, folded into the description for the paper trail.
    invoiceId?: string;
    // Plain "yyyy-MM-dd" the admin picked (defaults to today, backdatable).
    // Anchored at Cairo noon server-side and used as the generated
    // expense's own expenseDate -- see recordSupplierPayment_ in Code.gs.
    paymentDate?: string;
  }) => Promise<{ ok: boolean; error?: string; paymentId?: string }>;
  // Admin-only, password-confirmed data repair: backfills expenseDate,
  // relabels old-format categories, and backfills linkedPaymentId on
  // every supplierPayment Ledger entry recorded before the "critical
  // accounting mismatch" fix shipped.
  resyncSupplierPaymentExpenses: (
    confirmText: string, password: string,
  ) => Promise<{ ok: boolean; error?: string; count?: number; corrections?: { id: string; description: string; amount: number; fromExpenseDate: string | null; toExpenseDate: string | null; fromCategory: string; toCategory: string }[] }>;
  // السلف والخصومات الشهرية — admin-only, never tied to a shift/drawer.
  recordStaffAdvance: (p: {
    recipientName: string;
    amount: number;
    reason?: string;
    date?: string;
    // Default "monthly_payment" (Monthly Revenue). "cash_drawer" pays it
    // out of the active shift's till.
    paymentSource?: "monthly_payment" | "cash_drawer";
  }) => Promise<{ ok: boolean; error?: string; ledgerId?: string }>;
  supplierBalances: Record<string, number>;
  refreshSupplierBalances: () => Promise<void>;
  getSupplierLedger: (supplierId: string) => Promise<{ ok: boolean; error?: string; ledger?: { entries: SupplierLedgerEntry[]; currentBalance: number } }>;
  deletePurchase: (ledgerId: string) => Promise<{ ok: boolean; error?: string }>;
  updatePurchase: (p: { ledgerId: string; description?: string; category?: string; supplierId?: string; qty?: number; unitCost?: number }) => Promise<{ ok: boolean; error?: string }>;
  deleteSupplierInvoice: (invoiceId: string) => Promise<{ ok: boolean; error?: string }>;
  forceDeleteSupplierInvoice: (invoiceId: string, confirmText: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  clearExpensesLedger: (confirmText: string, password: string) => Promise<{ ok: boolean; error?: string; count?: number; totalCleared?: number }>;
  addFixedMonthlyCost: (params: {
    description: string;
    // Required unless a materialId is given below, in which case the
    // total is always derived server-side as qty * unitCost instead.
    amount?: number;
    category?: string;
    notes?: string;
    ts?: number;
    // Optional Inventory Sync -- ties this fixed/monthly expense to an
    // actual stock purchase (e.g. a monthly bulk coffee bean order),
    // exactly like a Daily Expense material purchase: appends a Batch
    // and bumps RawMaterials' reference cost, same as submitPurchase.
    materialId?: string;
    qty?: number;
    unitCost?: number;
  }) => Promise<{ ok: boolean; error?: string; item?: LedgerEntry }>;
  updateFixedMonthlyCost: (id: string, patch: { description?: string; amount?: number; category?: string; ts?: number }) => Promise<{ ok: boolean; error?: string }>;
  deleteFixedMonthlyCost: (id: string) => Promise<{ ok: boolean; error?: string }>;
  updateSupplierInvoice: (params: {
    invoiceId: string; items?: { id: string; qty: number; unitPrice: number }[];
    // Plain "YYYY-MM-DD" (preferred) or a legacy numeric epoch ms.
    invoiceDate?: string | number; paymentType?: "cash" | "deferred"; paymentSource?: string; description?: string;
    supplierId?: string; supplierName?: string; referenceNumber?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  deleteSupplierPayment: (paymentId: string) => Promise<{ ok: boolean; error?: string }>;
  migrateToCloud: (p: { password: string; cloudUrl: string; cloudSecret: string }) => Promise<
    { ok: true; tableSummary: Record<string, number>; accountsAdded: number } | { ok: false; error?: string; step?: "export" | "import" }
  >;
  approvePurchase: (ledgerId: string) => Promise<void>;
  rejectPurchase: (ledgerId: string, reason?: string) => Promise<void>;
  refreshLedger: () => Promise<void>;

  // Void workflow — cashiers request, admins auto-execute; requests only
  // affect the room's live order + inventory once approved.
  requestVoid: (v: { roomId: string; menuItemId: string; qty: number; reason: VoidReason; waiterName: string; approvingAdminUsername?: string; approvingAdminPassword?: string; routeUnapproved?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  reconcileUnapprovedVoid: (voidId: string, action: "approve" | "flag_discrepancy", note?: string) => Promise<{ ok: boolean; error?: string }>;
  verifyAdminAuth: (adminUsername: string, adminPassword: string) => Promise<{ ok: boolean; adminUsername: string | null }>;
  approveVoid: (voidId: string) => Promise<{ ok: boolean; error?: string }>;
  denyVoid: (voidId: string) => Promise<void>;

  // Staff Orders & Consumption — standard menu prices for costing, but
  // routed to a Staff Consumption Expense, never retail revenue.
  submitStaffOrder: (params: { staffId?: string; staffName: string; items: { menuItemId: string; qty: number }[] }) => Promise<{ ok: boolean; error?: string; staffOrder?: StaffOrder }>;
  endRoomAsStaffOrder: (roomId: string, staffName: string, frozenAt?: number) => Promise<{ ok: boolean; error?: string; staffOrder?: StaffOrder }>;
  refreshStaffOrders: () => Promise<void>;
  refreshStaffMembers: () => Promise<void>;
  addStaffMember: (name: string) => Promise<{ ok: boolean; error?: string; item?: StaffMember }>;
  updateStaffMember: (id: string, patch: Partial<Pick<StaffMember, "name" | "active">>) => Promise<{ ok: boolean; error?: string }>;
  deleteStaffMember: (id: string) => Promise<{ ok: boolean; error?: string }>;
  refreshEventBookings: () => Promise<void>;
  addEventBooking: (params: {
    customerName: string; phoneNumber: string; roomId?: string; roomName?: string;
    eventAt: number; eventEndAt?: number | null; packageType?: string | null; guestCount?: number | null; totalPackagePrice?: number | null;
    depositAmount: number; depositPaymentMethod: EventDepositPaymentMethod;
    description: string; status?: EventBookingStatus;
  }) => Promise<{ ok: boolean; error?: string; item?: EventBooking }>;
  updateEventBooking: (id: string, patch: Partial<Omit<EventBooking, "id" | "createdAt" | "createdBy">>) => Promise<{ ok: boolean; error?: string }>;
  deleteEventBooking: (id: string) => Promise<{ ok: boolean; error?: string }>;

  // Cross-zone transfer & interactive split
  transferZone: (sourceId: string, targetId: string, rateMode?: "single" | "multi") => Promise<{ ok: boolean; error?: string }>;
  openSplitInterface: (roomId: string) => Promise<void>;
  splitBill: (params: {
    roomId: string;
    mode: "items" | "amount";
    items?: { menuItemId: string; qty: number }[];
    customAmount?: number;
    paymentMethod: PaymentMethod;
    cashAmount?: number;
    secondaryAmount?: number;
    discountType?: "fixed" | "percent";
    discountValue?: number;
  }) => Promise<{ ok: boolean; error?: string; session?: Session }>;
  refreshActivityLogs: () => Promise<void>;
  refreshVoidRequests: () => Promise<void>;
}

const StoreContext = createContext<StoreContextValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [appState, setAppState] = useState<AppState>(emptyAppState);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [materials, setMaterials] = useState<RawMaterial[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [recurringExpenses, setRecurringExpenses] = useState<RecurringExpense[]>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [shiftExpenses, setShiftExpenses] = useState<LedgerEntry[]>([]);
  const [unpaidExpenses, setUnpaidExpenses] = useState<LedgerEntry[]>([]);
  const [supplierBalances, setSupplierBalances] = useState<Record<string, number>>({});
  const [pendingApprovals, setPendingApprovals] = useState<LedgerEntry[]>([]);
  const [voidRequests, setVoidRequests] = useState<VoidRequest[]>([]);
  const [activityLogs, setActivityLogs] = useState<AuditLogEntry[]>([]);
  const [staffOrders, setStaffOrders] = useState<StaffOrder[]>([]);
  const [staffMembers, setStaffMembers] = useState<StaffMember[]>([]);
  const [eventBookings, setEventBookings] = useState<EventBooking[]>([]);
  const [restockLog, setRestockLog] = useState<RestockLogEntry[]>([]);
  const [handover, setHandover] = useState<{ shift: Shift; sessions: Session[]; ledger: LedgerEntry[] } | null>(null);
  const [wasteInvoices, setWasteInvoices] = useState<WasteInvoice[]>([]);
  const [inventorySnapshotMonths, setInventorySnapshotMonths] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  // "synced" once at least one poll has succeeded since the last
  // attempt; "syncing" while a poll is in flight; "offline" after a
  // poll fails — the backend (cloud or local) couldn't be reached.
  const [connectionStatus, setConnectionStatus] = useState<"synced" | "syncing" | "offline">("syncing");
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  // The poll effect below only depends on [currentUser], so it would
  // otherwise capture a permanently-stale closure over `pending` (always
  // the initial empty set) — this ref is kept in sync on every change so
  // the poll can always read the true, current value without needing to
  // tear down and recreate its interval whenever pending changes.
  const pendingRef = useRef(pending);
  useEffect(() => { pendingRef.current = pending; }, [pending]);

  // Wraps any async action: marks `key` as pending immediately (so buttons
  // can show a spinner / disable themselves the instant they're clicked),
  // runs the real server call, then clears pending whether it succeeds or fails.
  const withPending = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    setPending((prev) => new Set(prev).add(key));
    try {
      return await fn();
    } finally {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const isPending = useCallback((key: string) => pending.has(key), [pending]);

  const refreshAccounts = useCallback(async (user: CurrentUser | null) => {
    if (user?.role === "admin") {
      try {
        setAccounts(await getAccountsFn());
      } catch {
        setAccounts([]);
      }
    } else {
      setAccounts([]);
    }
  }, []);

  // Materials/suppliers are read by both roles (procurement forms need
  // them); recurring expenses, ledger, the approval queue, and void
  // requests are admin-only.
  const refreshFinance = useCallback(async (user: CurrentUser | null) => {
    if (!user) {
      setMaterials([]); setSuppliers([]); setRecurringExpenses([]); setLedger([]); setShiftExpenses([]); setPendingApprovals([]); setVoidRequests([]); setActivityLogs([]); setStaffOrders([]); setRestockLog([]); setEventBookings([]);
      return;
    }
    try {
      const [mats, sups, restocks, staffMems, bookings] = await Promise.all([getRawMaterialsFn(), getSuppliersFn(), getRestockLogFn(), getStaffMembersFn(), getEventBookingsFn()]);
      setMaterials(mats);
      setSuppliers(sups);
      setRestockLog(restocks);
      setStaffMembers(staffMems);
      setEventBookings(bookings);
    } catch { /* leave as-is */ }
    // Dashboard's shift-scoped Expenses History is cashier-visible too
    // (getShiftExpensesFn is role-agnostic — it's the backend that
    // scopes the result to only the active shift), unlike everything
    // else in this block, which stays admin-only.
    try {
      setShiftExpenses(await getShiftExpensesFn());
    } catch { /* leave as-is */ }
    if (user.role === "admin") {
      try {
        const [exp, led, pend, voids, logs, staffOrds] = await Promise.all([
          getRecurringExpensesFn(), getLedgerFn(), getPendingApprovalsFn(), getVoidRequestsFn(), getActivityLogsFn(), getStaffOrdersFn(),
        ]);
        setRecurringExpenses(exp);
        setLedger(led);
        setPendingApprovals(pend);
        setVoidRequests(voids);
        setActivityLogs(logs);
        setStaffOrders(staffOrds);
      } catch { /* leave as-is */ }
    } else {
      setRecurringExpenses([]); setLedger([]); setPendingApprovals([]); setVoidRequests([]); setActivityLogs([]); setStaffOrders([]);
    }
  }, []);
  const refreshLedger: StoreContextValue["refreshLedger"] = async () => {
    try {
      setShiftExpenses(await getShiftExpensesFn());
    } catch { /* leave as-is */ }
    if (currentUser?.role !== "admin") return;
    const [led, pend] = await Promise.all([getLedgerFn(), getPendingApprovalsFn()]);
    setLedger(led);
    setPendingApprovals(pend);
  };

  useEffect(() => {
    (async () => {
      try {
        const user = await sessionFn();
        setCurrentUser(user);
        if (user) {
          const [state] = await Promise.all([getStateFn(), refreshAccounts(user), refreshFinance(user)]);
          setAppState(state);
          setConnectionStatus("synced");
          setLastSyncedAt(Date.now());
        }
      } finally {
        setReady(true);
      }
    })();
  }, [refreshAccounts, refreshFinance]);

  // Background polling — with multiple devices now sharing the same
  // backend (café, laptop, the owner's phone), a device otherwise
  // only sees another device's changes when the user happens to
  // perform an action that refreshes state. Skipped while the tab is
  // hidden/minimized, since there's no one there to show it to.
  useEffect(() => {
    if (!currentUser) return;
    const POLL_INTERVAL_MS = 12000;

    const poll = async () => {
      if (document.hidden) return;
      // A real mutation (like markOrdersPrintedToKitchen right after a
      // kitchen print) already gets the definitive, authoritative state
      // back in its own response — a slower-resolving poll response
      // that happened to be in flight from BEFORE that mutation must
      // never be allowed to overwrite it with older data. Skip
      // entirely if something is already pending when this poll would
      // start, and re-check right before applying the result too,
      // since a mutation could begin at any point while this request
      // is in flight.
      if (pendingRef.current.size > 0) return;
      setConnectionStatus((prev) => (prev === "offline" ? "syncing" : prev));
      try {
        const [state, bookings, staffMems, shiftExp] = await Promise.all([getStateFn(), getEventBookingsFn(), getStaffMembersFn(), getShiftExpensesFn()]);
        if (pendingRef.current.size > 0) return;
        setAppState(state);
        setEventBookings(bookings);
        setStaffMembers(staffMems);
        setShiftExpenses(shiftExp);
        setConnectionStatus("synced");
        setLastSyncedAt(Date.now());
      } catch (e) {
        console.error("Background sync poll failed:", e);
        setConnectionStatus("offline");
      }
    };

    const interval = setInterval(poll, POLL_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [currentUser]);

  const login: StoreContextValue["login"] = async (u, p) => {
    return withPending("login", async () => {
      const res = await loginFn({ data: { username: u, password: p } });
      if (!res.ok) return false;
      const user = { username: res.username, role: res.role };
      setCurrentUser(user);
      const [state] = await Promise.all([getStateFn(), refreshAccounts(user), refreshFinance(user)]);
      setAppState(state);
      return true;
    });
  };

  const logout = async () => {
    await logoutFn();
    setHandover(null);
    setCurrentUser(null);
    setAccounts([]);
    setMaterials([]); setSuppliers([]); setRecurringExpenses([]); setLedger([]); setPendingApprovals([]); setVoidRequests([]); setActivityLogs([]); setStaffOrders([]); setRestockLog([]);
    setAppState(emptyAppState);
  };

  const addAccount: StoreContextValue["addAccount"] = async (a) => {
    return withPending("addAccount", async () => {
      const res = await addAccountFn({ data: a });
      if (res.ok) await refreshAccounts(currentUser);
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteAccount: StoreContextValue["deleteAccount"] = async (username) => {
    return withPending(`deleteAccount:${username}`, async () => {
      await deleteAccountFn({ data: { username } });
      await refreshAccounts(currentUser);
    });
  };
  const updateAccount: StoreContextValue["updateAccount"] = async (originalUsername, patch) => {
    return withPending(`updateAccount:${originalUsername}`, async () => {
      const res = await updateAccountFn({ data: { originalUsername, ...patch } });
      if (res.ok) {
        await refreshAccounts(currentUser);
        if (currentUser?.username === originalUsername) {
          setCurrentUser({
            username: patch.username?.trim() || currentUser.username,
            role: patch.role ?? currentUser.role,
          });
        }
      }
      return res;
    });
  };

  const setRoomRate: StoreContextValue["setRoomRate"] = async (roomId, singleRate, multiRate) => {
    return withPending(`setRoomRate:${roomId}`, async () => {
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => (r.id === roomId ? { ...r, singleRate, multiRate } : r)),
      }));
      setAppState(await setRoomRateFn({ data: { roomId, singleRate, multiRate } }));
    });
  };
  const renameRoom: StoreContextValue["renameRoom"] = async (roomId, name) => {
    return withPending(`renameRoom:${roomId}`, async () => {
      try {
        const res = await renameRoomFn({ data: { roomId, name } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Rename failed unexpectedly." };
      }
    });
  };
  const addOwnerTable: StoreContextValue["addOwnerTable"] = async (name) => {
    return withPending("addOwnerTable", async () => {
      try {
        const res = await addOwnerTableFn({ data: { name } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error, room: res.room };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Adding the owner table failed unexpectedly." };
      }
    });
  };
  const deleteOwnerTable: StoreContextValue["deleteOwnerTable"] = async (roomId) => {
    return withPending(`deleteOwnerTable:${roomId}`, async () => {
      try {
        const res = await deleteOwnerTableFn({ data: { roomId } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Removing the owner table failed unexpectedly." };
      }
    });
  };
  const setRoomAvatar: StoreContextValue["setRoomAvatar"] = async (roomId, avatarDataUrl) => {
    return withPending(`setRoomAvatar:${roomId}`, async () => {
      try {
        const res = await setRoomAvatarFn({ data: { roomId, avatarDataUrl } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Photo upload failed unexpectedly." };
      }
    });
  };
  const startRoom: StoreContextValue["startRoom"] = async (roomId, rateMode, opts) => {
    return withPending(`startRoom:${roomId}`, async () => {
      const now = Date.now();
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => {
          if (r.id !== roomId || r.status === "active") return r;
          const birthday = !!opts?.birthday && r.zone === "room";
          const mode = birthday ? "multi" : rateMode;
          const rate = r.zone === "room" ? (mode === "multi" ? r.multiRate : r.singleRate) : 0;
          return { ...r, status: "active", startedAt: now, orders: [], hourlyRate: rate, rateMode: r.zone === "room" ? (mode ?? null) : null, isBirthday: birthday };
        }),
      }));
      const res = await startRoomFn({ data: { roomId, rateMode, birthday: !!opts?.birthday } });
      setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  const endRoom: StoreContextValue["endRoom"] = async (roomId, splitBill, paymentMethod, cashAmount, secondaryAmount, frozenAt, discount, timeSplitOverride) => {
    return withPending(`endRoom:${roomId}`, async () => {
      // No optimistic clear here — a mixed-payment split that doesn't sum
      // to the ticket total is rejected server-side, and the room must
      // stay exactly as it was so the cashier can correct the amounts.
      try {
        const res = await endRoomFn({ data: { roomId, splitBill, paymentMethod, cashAmount, secondaryAmount, frozenAt, timeSplitOverride, ...discount } });
        setAppState(res.state);
        if (res.session) await refreshLedger();
        return { session: res.session, error: res.error };
      } catch (err) {
        // A server function that throws (network failure, or a mismatch
        // against a stale Apps Script deployment) would otherwise vanish
        // as a silent unhandled rejection — always surface something.
        return { session: null, error: err instanceof Error ? err.message : "Checkout failed unexpectedly. Please try again." };
      }
    });
  };
  const pauseRoom: StoreContextValue["pauseRoom"] = async (roomId) => {
    return withPending(`pauseRoom:${roomId}`, async () => {
      const now = Date.now();
      // Instant feedback — flip to paused locally right away; a failed
      // request just gets overwritten by the server's real state below,
      // which is an automatic rollback since setAppState always takes
      // the server's word as final once the response comes back.
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => (r.id === roomId && !r.isPaused ? { ...r, isPaused: true, pausedAt: now } : r)),
      }));
      try {
        const res = await pauseRoomFn({ data: { roomId } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not pause session." };
      }
    });
  };
  const logWasteMarketing: StoreContextValue["logWasteMarketing"] = async (roomId, reason, note) => {
    return withPending(`logWasteMarketing:${roomId}`, async () => {
      try {
        const res = await logWasteMarketingFn({ data: { roomId, reason, note } });
        if (res.ok) { setAppState(res.state); await refreshLedger(); }
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not log waste/marketing." };
      }
    });
  };
  const nextKotNumber: StoreContextValue["nextKotNumber"] = async () => {
    if (!appState.activeShiftId) return { ok: false, error: "No active shift" };
    try {
      const res = await nextKotNumberFn({ data: { shiftId: appState.activeShiftId } });
      return { ok: res.ok, error: res.error, number: res.number };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Could not get ticket number." };
    }
  };
  const extendRoomTime: StoreContextValue["extendRoomTime"] = async (roomId, deltaSec) => {
    return withPending(`extendRoomTime:${roomId}`, async () => {
      try {
        const res = await extendRoomTimeFn({ data: { roomId, deltaSec } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not extend time." };
      }
    });
  };
  const switchRateMode: StoreContextValue["switchRateMode"] = async (roomId, newMode) => {
    return withPending(`switchRateMode:${roomId}`, async () => {
      try {
        const res = await switchRateModeFn({ data: { roomId, newMode } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not switch mode." };
      }
    });
  };
  const transferOrderItem: StoreContextValue["transferOrderItem"] = async (sourceRoomId, targetRoomId, menuItemId, qty) => {
    return withPending(`transferOrderItem:${sourceRoomId}:${menuItemId}`, async () => {
      try {
        const res = await transferOrderItemFn({ data: { sourceRoomId, targetRoomId, menuItemId, qty } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not transfer item." };
      }
    });
  };
  const reopenSession: StoreContextValue["reopenSession"] = async (sessionId) => {
    return withPending(`reopenSession:${sessionId}`, async () => {
      try {
        // withStockView_ on the backend re-reads sessions fresh from
        // their own table on every getState-shaped response, so the
        // returned state already reflects the session being removed —
        // no separate refresh call needed.
        const res = await reopenSessionFn({ data: { sessionId } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not reopen check." };
      }
    });
  };
  const moveSessionToShift: StoreContextValue["moveSessionToShift"] = async (sessionId, targetShiftId) => {
    return withPending(`moveSessionToShift:${sessionId}`, async () => {
      try {
        const res = await moveSessionToShiftFn({ data: { sessionId, targetShiftId } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not move this order." };
      }
    });
  };
  const recalculateClosedShift: StoreContextValue["recalculateClosedShift"] = async (shiftId, confirmText, password) => {
    return withPending(`recalculateShift:${shiftId}`, async () => {
      try {
        const res = await recalculateClosedShiftFn({ data: { shiftId, confirmText, password } });
        if (res.ok && res.state) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not recalculate this shift." };
      }
    });
  };
  const saveDailyReconciliation: StoreContextValue["saveDailyReconciliation"] = async (actualCash, instapayTotal, visaTotal) => {
    return withPending("saveDailyReconciliation", async () => {
      try {
        const res = await saveDailyReconciliationFn({ data: { actualCash, instapayTotal, visaTotal } });
        return { ok: res.ok, error: res.error, record: res.record };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not save reconciliation." };
      }
    });
  };
  const getDailyReconciliationHistory: StoreContextValue["getDailyReconciliationHistory"] = async () => {
    return getDailyReconciliationHistoryFn();
  };
  const resumeRoom: StoreContextValue["resumeRoom"] = async (roomId) => {
    return withPending(`resumeRoom:${roomId}`, async () => {
      const now = Date.now();
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => {
          if (r.id !== roomId || !r.isPaused) return r;
          const addedPause = r.pausedAt ? (now - r.pausedAt) / 1000 : 0;
          return { ...r, isPaused: false, pausedAt: null, pausedDurationSec: (r.pausedDurationSec || 0) + addedPause };
        }),
      }));
      try {
        const res = await resumeRoomFn({ data: { roomId } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not resume session." };
      }
    });
  };
  const addOrder: StoreContextValue["addOrder"] = async (roomId, menuItemId, qty, modifiers) => {
    return withPending(`addOrder:${roomId}`, async () => {
      const item = appState.menu.find((m) => m.id === menuItemId);
      const modKey = (modifiers || []).slice().sort().join("\u0001");
      if (item && canFulfill(menuItemId, qty)) {
        setAppState((prev) => {
          const newStock = prev.stock.map((stk) => {
            const ing = item.ingredients.find((i) => i.stockId === stk.id);
            return ing ? { ...stk, used: stk.used + ing.qty * qty } : stk;
          });
          const rooms = prev.rooms.map((r) => {
            if (r.id !== roomId) return r;
            const existing = r.orders.find((o) => o.menuItemId === menuItemId && (o.modifiers || []).slice().sort().join("\u0001") === modKey);
            const newOrders = existing
              ? r.orders.map((o) => (o === existing ? { ...o, qty: o.qty + qty } : o))
              : [...r.orders, { menuItemId, name: item.name, qty, price: item.price, modifiers: modifiers && modifiers.length ? modifiers : undefined }];
            return { ...r, orders: newOrders };
          });
          return { ...prev, rooms, stock: newStock };
        });
      }
      const res = await addOrderFn({ data: { roomId, menuItemId, qty, modifiers } });
      setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  // Fixes a mis-added item on a live check before it's printed/checked out —
  // set an exact quantity (or 0 to remove) rather than incrementing.
  const setOrderLineQty: StoreContextValue["setOrderLineQty"] = async (roomId, menuItemId, qty) => {
    return withPending(`orderLine:${roomId}:${menuItemId}`, async () => {
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => {
          if (r.id !== roomId) return r;
          const orders = qty <= 0
            ? r.orders.filter((o) => o.menuItemId !== menuItemId)
            : r.orders.map((o) => (o.menuItemId === menuItemId ? { ...o, qty } : o));
          return { ...r, orders };
        }),
      }));
      const res = await setOrderLineQtyFn({ data: { roomId, menuItemId, qty } });
      setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  const removeOrderLine: StoreContextValue["removeOrderLine"] = (roomId, menuItemId) =>
    setOrderLineQty(roomId, menuItemId, 0);
  const setOrderLineNote: StoreContextValue["setOrderLineNote"] = async (roomId, menuItemId, notes) => {
    return withPending(`orderNote:${roomId}:${menuItemId}`, async () => {
      setAppState((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) =>
          r.id !== roomId ? r : { ...r, orders: r.orders.map((o) => (o.menuItemId === menuItemId ? { ...o, notes } : o)) },
        ),
      }));
      const res = await setOrderLineNoteFn({ data: { roomId, menuItemId, notes } });
      setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  const markOrdersPrintedToKitchen: StoreContextValue["markOrdersPrintedToKitchen"] = async (roomId, menuItemIds) => {
    return withPending(`markPrinted:${roomId}`, async () => {
      try {
        const res = await markOrdersPrintedToKitchenFn({ data: { roomId, menuItemIds } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not update print status." };
      }
    });
  };
  const addMenuItem: StoreContextValue["addMenuItem"] = async (item) => {
    return withPending("addMenuItem", async () => {
      setAppState(await addMenuItemFn({ data: { item } }));
    });
  };
  const updateMenuItem: StoreContextValue["updateMenuItem"] = async (id, patch) => {
    return withPending(`updateMenuItem:${id}`, async () => {
      setAppState((prev) => ({ ...prev, menu: prev.menu.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
      setAppState(await updateMenuItemFn({ data: { id, patch } }));
    });
  };
  const deleteMenuItem: StoreContextValue["deleteMenuItem"] = async (id) => {
    return withPending(`deleteMenuItem:${id}`, async () => {
      setAppState((prev) => ({ ...prev, menu: prev.menu.filter((x) => x.id !== id) }));
      setAppState(await deleteMenuItemFn({ data: { id } }));
    });
  };
  const setActualCash: StoreContextValue["setActualCash"] = async (n) => {
    return withPending("setActualCash", async () => {
      setAppState((prev) => ({ ...prev, actualCashInput: n }));
      setAppState(await setActualCashFn({ data: { amount: n } }));
    });
  };

  // ---------- Raw materials / suppliers / recurring expenses ----------
  const addRawMaterial: StoreContextValue["addRawMaterial"] = async (m) => {
    return withPending("addRawMaterial", async () => {
      const res = await addRawMaterialFn({ data: m });
      if (res.ok) {
        setMaterials((prev) => [...prev, res.item]);
        if (res.state) setAppState(res.state);
      }
    });
  };
  const bulkAddRawMaterials: StoreContextValue["bulkAddRawMaterials"] = async (rows) => {
    return withPending("bulkAddRawMaterials", async () => {
      const res = await bulkAddRawMaterialsFn({ data: { rows } });
      if (res.ok) {
        setMaterials(await getRawMaterialsFn());
        setAppState(res.state);
      }
      return { ok: res.ok, added: res.added, skipped: res.skipped };
    });
  };
  const adjustStock: StoreContextValue["adjustStock"] = async (materialId, deltaQty, reason, note) => {
    return withPending(`adjustStock:${materialId}`, async () => {
      const res = await adjustStockFn({ data: { materialId, deltaQty, reason, note } });
      if (res.ok) setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  const setAbsoluteStock: StoreContextValue["setAbsoluteStock"] = async (materialId, targetQty, note) => {
    return withPending(`setAbsoluteStock:${materialId}`, async () => {
      const res = await setAbsoluteStockFn({ data: { materialId, targetQty, note } });
      if (res.ok) setAppState(res.state);
      return { ok: res.ok, error: res.error, before: res.before, after: res.after, delta: res.delta };
    });
  };
  const refreshRestockLog: StoreContextValue["refreshRestockLog"] = async () => {
    setRestockLog(await getRestockLogFn());
  };
  const refreshWasteInvoices: StoreContextValue["refreshWasteInvoices"] = async () => {
    setWasteInvoices(await getWasteInvoicesFn());
  };
  const submitWasteInvoice: StoreContextValue["submitWasteInvoice"] = async (materialId, wastedQty, reason, note) => {
    return withPending(`submitWasteInvoice:${materialId}`, async () => {
      const res = await submitWasteInvoiceFn({ data: { materialId, wastedQty, reason, note } });
      if (res.ok) {
        if (res.state) setAppState(res.state);
        await refreshWasteInvoices();
        // The ledger is admin-only; a cashier's waste entry still syncs to it
        // on the backend, they just don't read it back.
        if (currentUser?.role === "admin") await refreshLedger();
      }
      return { ok: res.ok, error: res.error, invoice: res.invoice };
    });
  };
  const restockMaterial: StoreContextValue["restockMaterial"] = async (materialId, qtyAdded, unitCost) => {
    return withPending(`restockMaterial:${materialId}`, async () => {
      try {
        const res = await restockMaterialFn({ data: { materialId, qtyAdded, unitCost } });
        if (res.ok) {
          setAppState(res.state);
          await refreshRestockLog();
        }
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Restock failed unexpectedly." };
      }
    });
  };
  const setActualStock: StoreContextValue["setActualStock"] = async (materialId, actualStock, reason) => {
    return withPending(`setActualStock:${materialId}`, async () => {
      try {
        const res = await setActualStockFn({ data: { materialId, actualStock, reason } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error, variance: res.variance };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not save actual stock." };
      }
    });
  };
  const realignStock: StoreContextValue["realignStock"] = async (counts, note) => {
    return withPending("realignStock", async () => {
      try {
        const res = await realignStockFn({ data: { counts, note } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error, adjusted: res.adjusted };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not save the physical count." };
      }
    });
  };
  const getStockTrace: StoreContextValue["getStockTrace"] = async (materialId) => {
    return getStockTraceFn({ data: { materialId } });
  };
  const resetMenuAndRecipes: StoreContextValue["resetMenuAndRecipes"] = async (password) => {
    return withPending("resetMenuAndRecipes", async () => {
      const res = await resetMenuAndRecipesFn({ data: { password } });
      if (res.ok) {
        setAppState(res.state);
        setMaterials(await getRawMaterialsFn());
      }
      return { ok: res.ok, error: res.error, materialsCreated: res.materialsCreated, itemsCreated: res.itemsCreated, unresolved: res.unresolved };
    });
  };
  const updateRawMaterial: StoreContextValue["updateRawMaterial"] = async (id, patch) => {
    return withPending(`updateRawMaterial:${id}`, async () => {
      const res = await updateRawMaterialFn({ data: { id, patch } });
      if (res.ok) {
        setMaterials((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
        // The server is now the authority on stock after an edit — an
        // Opening Stock change moves real inventory (new batch or FIFO
        // consumption), which the client has no safe way to recompute
        // itself. Use exactly what comes back instead of hand-patching
        // individual computed fields.
        if (res.state) setAppState(res.state);
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteRawMaterial: StoreContextValue["deleteRawMaterial"] = async (id) => {
    return withPending(`deleteRawMaterial:${id}`, async () => {
      const res = await deleteRawMaterialFn({ data: { id } });
      if (res.ok) setMaterials((prev) => prev.filter((m) => m.id !== id));
    });
  };
  const addSupplier: StoreContextValue["addSupplier"] = async (s) => {
    return withPending("addSupplier", async () => {
      const res = await addSupplierFn({ data: s });
      if (res.ok) setSuppliers((prev) => [...prev, res.item]);
    });
  };
  const updateSupplier: StoreContextValue["updateSupplier"] = async (id, patch) => {
    return withPending(`updateSupplier:${id}`, async () => {
      const res = await updateSupplierFn({ data: { id, patch } });
      if (res.ok) setSuppliers((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
    });
  };
  const deleteSupplier: StoreContextValue["deleteSupplier"] = async (id) => {
    return withPending(`deleteSupplier:${id}`, async () => {
      const res = await deleteSupplierFn({ data: { id } });
      if (res.ok) setSuppliers((prev) => prev.filter((s) => s.id !== id));
    });
  };
  const addRecurringExpense: StoreContextValue["addRecurringExpense"] = async (e) => {
    return withPending("addRecurringExpense", async () => {
      const res = await addRecurringExpenseFn({ data: e });
      if (res.ok) setRecurringExpenses((prev) => [...prev, res.item]);
    });
  };
  const updateRecurringExpense: StoreContextValue["updateRecurringExpense"] = async (id, patch) => {
    return withPending(`updateRecurringExpense:${id}`, async () => {
      const res = await updateRecurringExpenseFn({ data: { id, patch } });
      if (res.ok) setRecurringExpenses((prev) => prev.map((e) => (e.id === id ? { ...e, ...patch } : e)));
    });
  };
  const deleteRecurringExpense: StoreContextValue["deleteRecurringExpense"] = async (id) => {
    return withPending(`deleteRecurringExpense:${id}`, async () => {
      const res = await deleteRecurringExpenseFn({ data: { id } });
      if (res.ok) setRecurringExpenses((prev) => prev.filter((e) => e.id !== id));
    });
  };
  const logRecurringExpensePayment: StoreContextValue["logRecurringExpensePayment"] = async (e) => {
    return withPending("logRecurringExpensePayment", async () => {
      await logRecurringExpensePaymentFn({ data: e });
      await refreshLedger();
    });
  };

  // ---------- Procurement ----------
  const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        resolve(result.split(",")[1] ?? "");
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

  const submitPurchase: StoreContextValue["submitPurchase"] = async (p) => {
    return withPending("submitPurchase", async () => {
      const receiptBase64 = p.receiptFile ? await fileToBase64(p.receiptFile) : undefined;
      const res = await submitPurchaseFn({
        data: {
          purchaseType: p.purchaseType,
          materialId: p.materialId,
          qty: p.qty,
          unitCost: p.unitCost,
          supplierId: p.supplierId,
          category: p.category,
          description: p.description,
          paymentStatus: p.paymentStatus,
          paymentSource: p.paymentStatus === "paid" ? p.paymentSource : undefined,
          expenseScope: p.expenseScope,
          shiftId: appState.activeShiftId,
          targetShiftId: p.targetShiftId,
          receiptBase64,
          receiptMimeType: p.receiptFile?.type || undefined,
        },
      });
      if (res.ok) {
        // These are all secondary refreshes for UI freshness — none of
        // them should ever be able to prevent the primary result below
        // from reaching the caller and letting the button show a
        // message, which is exactly what silently hanging would do.
        try {
          await refreshLedger();
          if (currentUser?.role === "admin") setAppState(await getStateFn());
          if (res.status === "approved" && p.paymentStatus === "unpaid") await refreshUnpaidExpenses();
        } catch (e) {
          console.error("Post-submit refresh failed (submission itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error, status: res.status };
    });
  };
  const submitExpense: StoreContextValue["submitExpense"] = async (p) => {
    return withPending("submitExpense", async () => {
      const receiptBase64 = p.receiptFile ? await fileToBase64(p.receiptFile) : undefined;
      const res = await submitExpenseFn({
        data: {
          itemName: p.itemName,
          category: p.category,
          amount: p.amount,
          notes: p.notes,
          supplierId: p.supplierId,
          paymentStatus: p.paymentStatus,
          paymentSource: p.paymentStatus === "paid" ? p.paymentSource : undefined,
          shiftId: appState.activeShiftId,
          receiptBase64,
          receiptMimeType: p.receiptFile?.type || undefined,
          materialId: p.materialId,
          qty: p.qty,
          unitCost: p.unitCost,
        },
      });
      if (res.ok) {
        try {
          await refreshLedger();
          if (currentUser?.role === "admin") setAppState(await getStateFn());
          if (res.status === "approved" && p.paymentStatus === "unpaid") await refreshUnpaidExpenses();
        } catch (e) {
          console.error("Post-submit refresh failed (submission itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error, status: res.status };
    });
  };
  const submitBackdatedExpense: StoreContextValue["submitBackdatedExpense"] = async (p) => {
    return withPending("submitBackdatedExpense", async () => {
      const receiptBase64 = p.receiptFile ? await fileToBase64(p.receiptFile) : undefined;
      const res = await submitBackdatedExpenseFn({
        data: {
          itemName: p.itemName,
          category: p.category,
          amount: p.amount,
          notes: p.notes,
          supplierId: p.supplierId,
          paymentStatus: p.paymentStatus,
          paymentSource: p.paymentStatus === "paid" ? p.paymentSource : undefined,
          targetShiftId: p.targetShiftId,
          receiptBase64,
          receiptMimeType: p.receiptFile?.type || undefined,
          materialId: p.materialId,
          qty: p.qty,
          unitCost: p.unitCost,
        },
      });
      if (res.ok) {
        try {
          await refreshLedger();
          if (currentUser?.role === "admin") setAppState(await getStateFn());
        } catch (e) {
          console.error("Post-submit refresh failed (submission itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const editExpense: StoreContextValue["editExpense"] = async (id, patch) => {
    return withPending(`editExpense:${id}`, async () => {
      const res = await editExpenseFn({ data: { id, patch } });
      if (res.ok) {
        try {
          await refreshLedger();
          if (currentUser?.role === "admin") setAppState(await getStateFn());
        } catch (e) {
          console.error("Post-edit refresh failed (edit itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteExpense: StoreContextValue["deleteExpense"] = async (id) => {
    return withPending(`deleteExpense:${id}`, async () => {
      const res = await deleteExpenseFn({ data: { id } });
      if (res.ok) {
        try {
          await refreshLedger();
          if (currentUser?.role === "admin") setAppState(await getStateFn());
        } catch (e) {
          console.error("Post-delete refresh failed (delete itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const backfillExpenseDates: StoreContextValue["backfillExpenseDates"] = async (fromDate, toDate, confirmText, password) => {
    return withPending("backfillExpenseDates", async () => {
      try {
        const res = await backfillExpenseDatesFn({ data: { fromDate, toDate, confirmText, password } });
        if (res.ok) await refreshLedger();
        return { ok: res.ok, error: res.error, count: res.count, corrections: res.corrections };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not recalculate expense dates." };
      }
    });
  };
  const resyncSupplierPaymentExpenses: StoreContextValue["resyncSupplierPaymentExpenses"] = async (confirmText, password) => {
    return withPending("resyncSupplierPaymentExpenses", async () => {
      try {
        const res = await resyncSupplierPaymentExpensesFn({ data: { confirmText, password } });
        if (res.ok) await refreshLedger();
        return { ok: res.ok, error: res.error, count: res.count, corrections: res.corrections };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not resync supplier payments." };
      }
    });
  };
  const refreshUnpaidExpenses: StoreContextValue["refreshUnpaidExpenses"] = async () => {
    setUnpaidExpenses(await getUnpaidExpensesFn());
  };
  const settleExpense: StoreContextValue["settleExpense"] = async (ledgerId, paymentSource) => {
    return withPending(`settleExpense:${ledgerId}`, async () => {
      const res = await settleExpenseFn({ data: { ledgerId, paymentSource } });
      if (res.ok) {
        setUnpaidExpenses((prev) => prev.filter((e) => e.id !== ledgerId));
        await refreshLedger();
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const submitPurchaseInvoice: StoreContextValue["submitPurchaseInvoice"] = async (p) => {
    return withPending("submitPurchaseInvoice", async () => {
      const res = await submitPurchaseInvoiceFn({ data: { ...p, shiftId: appState.activeShiftId } });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshSupplierBalances();
          // A cash/Monthly Payment invoice writes a Ledger entry -- without
          // this, Reports (Fixed Monthly Costs, Expenses, Net Profit) and
          // the Dashboard's shift expenses kept showing stale figures
          // until the next unrelated refresh.
          await refreshLedger();
        } catch (e) {
          console.error("Post-invoice refresh failed (invoice itself still succeeded):", e);
        }
      }
      return { ok: res.ok, error: res.error, invoiceId: res.invoiceId, totalAmount: res.totalAmount, itemCount: res.itemCount };
    });
  };
  const recordSupplierPayment: StoreContextValue["recordSupplierPayment"] = async (p) => {
    return withPending("recordSupplierPayment", async () => {
      const res = await recordSupplierPaymentFn({ data: { ...p, shiftId: appState.activeShiftId } });
      if (res.ok) {
        try { await refreshSupplierBalances(); } catch (e) { console.error("refreshSupplierBalances failed:", e); }
        // So Reports (Daily/Monthly Expense totals, Net Profit) and the
        // Shift Reconciliation drawer figure reflect this payment right
        // away, without the admin needing to leave and come back.
        try { await refreshLedger(); } catch (e) { console.error("refreshLedger failed:", e); }
      }
      return { ok: res.ok, error: res.error, paymentId: res.paymentId };
    });
  };
  const recordStaffAdvance: StoreContextValue["recordStaffAdvance"] = async (p) => {
    return withPending("recordStaffAdvance", async () => {
      const res = await recordStaffAdvanceFn({ data: p });
      if (res.ok) {
        try { await refreshLedger(); } catch (e) { console.error("refreshLedger failed:", e); }
      }
      return { ok: res.ok, error: res.error, ledgerId: res.ledgerId };
    });
  };
  const refreshSupplierBalances: StoreContextValue["refreshSupplierBalances"] = async () => {
    setSupplierBalances(await getSupplierBalancesFn());
  };
  const getSupplierLedger: StoreContextValue["getSupplierLedger"] = async (supplierId) => {
    const res = await getSupplierLedgerFn({ data: { supplierId } });
    return { ok: res.ok, error: res.error, ledger: res.ledger };
  };
  const deletePurchase: StoreContextValue["deletePurchase"] = async (ledgerId) => {
    return withPending(`deletePurchase:${ledgerId}`, async () => {
      const res = await deletePurchaseFn({ data: { ledgerId } });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshLedger();
        } catch (e) { console.error("Post-delete refresh failed (delete itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const updatePurchase: StoreContextValue["updatePurchase"] = async (p) => {
    return withPending(`updatePurchase:${p.ledgerId}`, async () => {
      const res = await updatePurchaseFn({ data: p });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshLedger();
        } catch (e) { console.error("Post-update refresh failed (update itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteSupplierInvoice: StoreContextValue["deleteSupplierInvoice"] = async (invoiceId) => {
    return withPending(`deleteSupplierInvoice:${invoiceId}`, async () => {
      const res = await deleteSupplierInvoiceFn({ data: { invoiceId } });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshSupplierBalances();
        } catch (e) { console.error("Post-delete refresh failed (delete itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const forceDeleteSupplierInvoice: StoreContextValue["forceDeleteSupplierInvoice"] = async (invoiceId, confirmText, password) => {
    return withPending(`forceDeleteSupplierInvoice:${invoiceId}`, async () => {
      const res = await forceDeleteSupplierInvoiceFn({ data: { invoiceId, confirmText, password } });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshSupplierBalances();
        } catch (e) { console.error("Post-force-delete refresh failed (delete itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const clearExpensesLedger: StoreContextValue["clearExpensesLedger"] = async (confirmText, password) => {
    return withPending("clearExpensesLedger", async () => {
      const res = await clearExpensesLedgerFn({ data: { confirmText, password } });
      if (res.ok && res.state) setAppState(res.state);
      return { ok: res.ok, error: res.error, count: res.count, totalCleared: res.totalCleared };
    });
  };
  const addFixedMonthlyCost: StoreContextValue["addFixedMonthlyCost"] = async (params) => {
    return withPending("addFixedMonthlyCost", async () => {
      const res = await addFixedMonthlyCostFn({ data: params });
      if (res.ok) await refreshLedger();
      return { ok: res.ok, error: res.error, item: res.item };
    });
  };
  const updateFixedMonthlyCost: StoreContextValue["updateFixedMonthlyCost"] = async (id, patch) => {
    return withPending(`updateFixedMonthlyCost:${id}`, async () => {
      const res = await updateFixedMonthlyCostFn({ data: { id, patch } });
      if (res.ok) await refreshLedger();
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteFixedMonthlyCost: StoreContextValue["deleteFixedMonthlyCost"] = async (id) => {
    return withPending(`deleteFixedMonthlyCost:${id}`, async () => {
      const res = await deleteFixedMonthlyCostFn({ data: { id } });
      if (res.ok) await refreshLedger();
      return { ok: res.ok, error: res.error };
    });
  };
  const updateSupplierInvoice: StoreContextValue["updateSupplierInvoice"] = async (params) => {
    return withPending(`updateSupplierInvoice:${params.invoiceId}`, async () => {
      const res = await updateSupplierInvoiceFn({ data: params });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshSupplierBalances();
        } catch (e) { console.error("Post-edit refresh failed (edit itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteSupplierPayment: StoreContextValue["deleteSupplierPayment"] = async (paymentId) => {
    return withPending(`deleteSupplierPayment:${paymentId}`, async () => {
      const res = await deleteSupplierPaymentFn({ data: { paymentId } });
      if (res.ok) {
        try {
          if (res.state) setAppState(res.state);
          await refreshSupplierBalances();
        } catch (e) { console.error("Post-delete refresh failed (delete itself still succeeded):", e); }
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const migrateToCloud: StoreContextValue["migrateToCloud"] = async (p) => {
    return withPending("migrateToCloud", async () => {
      const res = await migrateToCloudFn({ data: p });
      return res;
    });
  };
  const approvePurchase: StoreContextValue["approvePurchase"] = async (ledgerId) => {
    return withPending(`approvePurchase:${ledgerId}`, async () => {
      const res = await approvePurchaseFn({ data: { ledgerId } });
      if (res.ok) {
        await refreshLedger();
        setAppState(await getStateFn());
      }
    });
  };
  const rejectPurchase: StoreContextValue["rejectPurchase"] = async (ledgerId, reason) => {
    return withPending(`rejectPurchase:${ledgerId}`, async () => {
      await rejectPurchaseFn({ data: { ledgerId, reason } });
      await refreshLedger();
    });
  };

  // ---------- Void workflow ----------
  const refreshVoidRequests = async () => {
    if (currentUser?.role !== "admin") return;
    setVoidRequests(await getVoidRequestsFn());
  };
  const requestVoid: StoreContextValue["requestVoid"] = async (v) => {
    return withPending(`requestVoid:${v.roomId}:${v.menuItemId}`, async () => {
      const res = await requestVoidFn({ data: v });
      if (res.ok) {
        setAppState(res.state);
        await refreshVoidRequests();
        await refreshLedger();
      }
      return { ok: res.ok, error: res.error };
    });
  };
  const reconcileUnapprovedVoid: StoreContextValue["reconcileUnapprovedVoid"] = async (voidId, action, note) => {
    return withPending(`reconcileUnapprovedVoid:${voidId}`, async () => {
      const res = await reconcileUnapprovedVoidFn({ data: { voidId, action, note } });
      if (res.ok) await refreshVoidRequests();
      return { ok: res.ok, error: res.error };
    });
  };
  const verifyAdminAuth: StoreContextValue["verifyAdminAuth"] = async (adminUsername, adminPassword) => {
    return withPending("verifyAdminAuth", async () => {
      try {
        return await verifyAdminAuthFn({ data: { adminUsername, adminPassword } });
      } catch {
        return { ok: false, adminUsername: null };
      }
    });
  };
  const approveVoid: StoreContextValue["approveVoid"] = async (voidId) => {
    return withPending(`approveVoid:${voidId}`, async () => {
      const res = await approveVoidFn({ data: { voidId } });
      if (res.ok && res.state) setAppState(res.state);
      await refreshVoidRequests();
      await refreshLedger();
      return { ok: res.ok, error: res.error };
    });
  };
  const denyVoid: StoreContextValue["denyVoid"] = async (voidId) => {
    return withPending(`denyVoid:${voidId}`, async () => {
      await denyVoidFn({ data: { voidId } });
      await refreshVoidRequests();
    });
  };

  // ---------- Staff Orders & Consumption ----------
  const refreshStaffOrders: StoreContextValue["refreshStaffOrders"] = async () => {
    if (currentUser?.role !== "admin") return;
    setStaffOrders(await getStaffOrdersFn());
  };
  const refreshStaffMembers: StoreContextValue["refreshStaffMembers"] = async () => {
    setStaffMembers(await getStaffMembersFn());
  };
  const addStaffMember: StoreContextValue["addStaffMember"] = async (name) => {
    return withPending("addStaffMember", async () => {
      const res = await addStaffMemberFn({ data: { name } });
      if (res.ok) await refreshStaffMembers();
      return { ok: res.ok, error: res.error, item: res.item };
    });
  };
  const updateStaffMember: StoreContextValue["updateStaffMember"] = async (id, patch) => {
    return withPending(`updateStaffMember:${id}`, async () => {
      const res = await updateStaffMemberFn({ data: { id, patch } });
      if (res.ok) await refreshStaffMembers();
      return { ok: res.ok };
    });
  };
  const deleteStaffMember: StoreContextValue["deleteStaffMember"] = async (id) => {
    return withPending(`deleteStaffMember:${id}`, async () => {
      const res = await deleteStaffMemberFn({ data: { id } });
      if (res.ok) await refreshStaffMembers();
      return { ok: res.ok };
    });
  };
  const refreshEventBookings: StoreContextValue["refreshEventBookings"] = async () => {
    setEventBookings(await getEventBookingsFn());
  };
  const addEventBooking: StoreContextValue["addEventBooking"] = async (params) => {
    return withPending("addEventBooking", async () => {
      const res = await addEventBookingFn({ data: params });
      if (res.ok) await refreshEventBookings();
      return { ok: res.ok, error: res.error, item: res.item };
    });
  };
  const updateEventBooking: StoreContextValue["updateEventBooking"] = async (id, patch) => {
    return withPending(`updateEventBooking:${id}`, async () => {
      const res = await updateEventBookingFn({ data: { id, patch } });
      if (res.ok) await refreshEventBookings();
      return { ok: res.ok, error: res.error };
    });
  };
  const deleteEventBooking: StoreContextValue["deleteEventBooking"] = async (id) => {
    return withPending(`deleteEventBooking:${id}`, async () => {
      const res = await deleteEventBookingFn({ data: { id } });
      if (res.ok) await refreshEventBookings();
      return { ok: res.ok, error: res.error };
    });
  };
  const submitStaffOrder: StoreContextValue["submitStaffOrder"] = async (params) => {
    return withPending("submitStaffOrder", async () => {
      try {
        const res = await submitStaffOrderFn({ data: params });
        if (res.ok) {
          setAppState(res.state);
          await refreshStaffOrders();
          await refreshLedger();
        }
        return { ok: res.ok, error: res.error, staffOrder: res.staffOrder };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Staff order failed unexpectedly." };
      }
    });
  };
  const endRoomAsStaffOrder: StoreContextValue["endRoomAsStaffOrder"] = async (roomId, staffName, frozenAt) => {
    return withPending(`endRoomAsStaffOrder:${roomId}`, async () => {
      try {
        const res = await endRoomAsStaffOrderFn({ data: { roomId, staffName, frozenAt } });
        if (res.ok) {
          setAppState(res.state);
          await refreshStaffOrders();
          await refreshLedger();
        }
        return { ok: res.ok, error: res.error, staffOrder: res.staffOrder };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not close as staff order." };
      }
    });
  };

  // ---------- Cross-zone transfer & interactive split ----------
  const transferZone: StoreContextValue["transferZone"] = async (sourceId, targetId, rateMode) => {
    return withPending(`transfer:${sourceId}`, async () => {
      const res = await transferZoneFn({ data: { sourceId, targetId, rateMode } });
      if (res.ok) setAppState(res.state);
      return { ok: res.ok, error: res.error };
    });
  };
  const openSplitInterface: StoreContextValue["openSplitInterface"] = async (roomId) => {
    // Fire-and-forget audit log of the moment the split UI opened — not
    // pending-tracked since it has no loading state of its own to show.
    await logSplitInterfaceOpenedFn({ data: { roomId } });
  };
  const splitBill: StoreContextValue["splitBill"] = async (params) => {
    return withPending(`splitBill:${params.roomId}`, async () => {
      try {
        const res = await splitBillFn({ data: params });
        if (res.ok) { setAppState(res.state); await refreshLedger(); }
        return { ok: res.ok, error: res.error, session: res.session };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Split payment failed unexpectedly. Please try again." };
      }
    });
  };
  const refreshActivityLogs: StoreContextValue["refreshActivityLogs"] = async () => {
    if (currentUser?.role !== "admin") return;
    setActivityLogs(await getActivityLogsFn());
  };
  const setFraudThreshold: StoreContextValue["setFraudThreshold"] = async (percent) => {
    return withPending("setFraudThreshold", async () => {
      setAppState(await setFraudThresholdFn({ data: { percent } }));
    });
  };

  const openShift: StoreContextValue["openShift"] = async (openingBalance, coords) => {
    return withPending("openShift", async () => {
      const res = await openShiftFn({ data: { openingBalance, lat: coords?.lat, lng: coords?.lng } });
      setAppState(res.state);
      return { ok: res.ok, error: res.error, orphaned: res.orphaned };
    });
  };
  const attachOrphanedToShift: StoreContextValue["attachOrphanedToShift"] = async () => {
    return withPending("attachOrphanedToShift", async () => {
      const res = await attachOrphanedToShiftFn();
      if (res.ok) setAppState(res.state);
      return { ok: res.ok, error: res.error, count: res.count, total: res.total };
    });
  };
  const endShift: StoreContextValue["endShift"] = async (actualCash, coords) => {
    return withPending("endShift", async () => {
      const closingShiftId = appState.activeShiftId;
      const res = await endShiftFn({ data: { actualCash, lat: coords?.lat, lng: coords?.lng } });
      // Strict reset: once a shift closes, wipe any locally-cached view of
      // it immediately so the next shift never glimpses the previous one's
      // numbers, even for the instant before the fresh state arrives.
      const z = res.zReport ?? null;
      // Cashiers get the handover screen (their own Z-report + sign-out);
      // set it BEFORE the state update so the app never flashes the
      // "open a new shift" gate for the outgoing cashier.
      if (res.ok && z && z.shift && currentUser?.role !== "admin") setHandover(z);
      setAppState(res.state);
      const closedShift = z?.shift ?? res.state.shifts.find((sh) => sh.id === closingShiftId);
      return { ok: res.ok, error: res.error, closedShift, zReport: z };
    });
  };
  const forceEndShift: StoreContextValue["forceEndShift"] = async (actualCash) => {
    return withPending("forceEndShift", async () => {
      setAppState(await forceEndShiftFn({ data: { actualCash } }));
    });
  };
  const closeBusinessDay: StoreContextValue["closeBusinessDay"] = async () => {
    return withPending("closeBusinessDay", async () => {
      try {
        const res = await closeBusinessDayFn();
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not close business day." };
      }
    });
  };
  const resetForProduction: StoreContextValue["resetForProduction"] = async (password) => {
    return withPending("resetForProduction", async () => {
      try {
        const res = await resetForProductionFn({ data: { password } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Reset failed unexpectedly." };
      }
    });
  };
  const resetKeepingInventoryAndLedger: StoreContextValue["resetKeepingInventoryAndLedger"] = async (password) => {
    return withPending("resetKeepingInventoryAndLedger", async () => {
      try {
        const res = await resetKeepingInventoryAndLedgerFn({ data: { password } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Reset failed unexpectedly." };
      }
    });
  };
  const freshDayOneReset: StoreContextValue["freshDayOneReset"] = async (password, confirmText) => {
    return withPending("freshDayOneReset", async () => {
      try {
        const res = await freshDayOneResetFn({ data: { password, confirmText } });
        if (res.ok) setAppState(res.state);
        return { ok: res.ok, error: res.error, backup: res.backup, summary: res.summary };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Reset failed unexpectedly." };
      }
    });
  };
  const resetInventory: StoreContextValue["resetInventory"] = async (password) => {
    return withPending("resetInventory", async () => {
      try {
        const res = await resetInventoryFn({ data: { password } });
        if (res.ok) {
          setAppState(res.state);
          setMaterials(await getRawMaterialsFn());
          await Promise.all([refreshRestockLog(), refreshWasteInvoices()]);
        }
        return { ok: res.ok, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Reset failed unexpectedly." };
      }
    });
  };
  const rolloverInventory: StoreContextValue["rolloverInventory"] = async () => {
    return withPending("rolloverInventory", async () => {
      try {
        const res = await rolloverInventoryFn();
        if (res.ok) {
          setAppState(res.state);
          setMaterials(await getRawMaterialsFn());
          setInventorySnapshotMonths(await getInventorySnapshotMonthsFn());
        }
        return { ok: res.ok, error: res.error, count: res.count, month: res.month };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Rollover failed unexpectedly." };
      }
    });
  };
  const refreshInventorySnapshotMonths: StoreContextValue["refreshInventorySnapshotMonths"] = async () => {
    setInventorySnapshotMonths(await getInventorySnapshotMonthsFn());
  };
  const getInventorySnapshotsForMonth: StoreContextValue["getInventorySnapshotsForMonth"] = async (month) => {
    return getInventorySnapshotsFn({ data: { month } });
  };
  const setGeofenceConfig: StoreContextValue["setGeofenceConfig"] = async (cfg) => {
    return withPending("setGeofenceConfig", async () => {
      setAppState(await setGeofenceConfigFn({ data: cfg }));
    });
  };

  // Pure client-side helpers — non-authoritative, just for instant UI feedback.
  // Every mutation is re-validated on the server regardless of what these return.
  const canFulfill: StoreContextValue["canFulfill"] = (menuItemId) => {
    // Stock never blocks a sale: shortfalls are deducted as negative stock.
    return !!appState.menu.find((m) => m.id === menuItemId);
  };
  const computeElapsed = (room: Room, asOf?: number) => {
    if (!room.startedAt || room.status !== "active") return 0;
    const now = asOf ?? Date.now();
    const raw = (now - room.startedAt) / 1000;
    const pausedSoFar = (room.pausedDurationSec || 0) + (room.isPaused && room.pausedAt ? (now - room.pausedAt) / 1000 : 0);
    return Math.max(0, Math.floor(raw - pausedSoFar + (room.timeAdjustmentSec || 0)));
  };

  const state: State = { ...appState, currentUser, accounts, materials, suppliers, recurringExpenses, ledger, shiftExpenses, pendingApprovals, voidRequests, activityLogs, staffOrders, staffMembers, eventBookings, restockLog };
  const activeShift = appState.shifts.find((s) => s.id === appState.activeShiftId) ?? null;

  const value: StoreContextValue = {
    state, ready, connectionStatus, lastSyncedAt, login, logout, handover, addAccount, updateAccount, deleteAccount,
    setRoomRate, renameRoom, addOwnerTable, deleteOwnerTable, setRoomAvatar, startRoom, endRoom, pauseRoom, resumeRoom, logWasteMarketing, nextKotNumber, extendRoomTime, switchRateMode, transferOrderItem, reopenSession, moveSessionToShift, recalculateClosedShift, saveDailyReconciliation, getDailyReconciliationHistory, addOrder, setOrderLineQty, setOrderLineNote, markOrdersPrintedToKitchen, removeOrderLine,
    addMenuItem, updateMenuItem, deleteMenuItem, setActualCash, canFulfill,
    computeElapsed, isPending, activeShift, openShift, attachOrphanedToShift, endShift, forceEndShift, closeBusinessDay, resetForProduction, resetKeepingInventoryAndLedger, resetInventory, freshDayOneReset, rolloverInventory, inventorySnapshotMonths, refreshInventorySnapshotMonths, getInventorySnapshotsForMonth,
    addRawMaterial, bulkAddRawMaterials, updateRawMaterial, deleteRawMaterial, adjustStock, setAbsoluteStock, realignStock, getStockTrace, restockMaterial, refreshRestockLog, setActualStock, resetMenuAndRecipes,
    submitWasteInvoice, wasteInvoices, refreshWasteInvoices,
    addSupplier, updateSupplier, deleteSupplier,
    addRecurringExpense, updateRecurringExpense, deleteRecurringExpense, logRecurringExpensePayment,
    submitPurchase, submitExpense, submitBackdatedExpense, editExpense, deleteExpense, backfillExpenseDates, resyncSupplierPaymentExpenses, unpaidExpenses, refreshUnpaidExpenses, settleExpense, submitPurchaseInvoice, recordSupplierPayment, recordStaffAdvance, supplierBalances, refreshSupplierBalances, getSupplierLedger, deletePurchase, updatePurchase, deleteSupplierInvoice, forceDeleteSupplierInvoice, clearExpensesLedger, addFixedMonthlyCost, updateFixedMonthlyCost, deleteFixedMonthlyCost, updateSupplierInvoice, deleteSupplierPayment, migrateToCloud, approvePurchase, rejectPurchase, refreshLedger,
    requestVoid, verifyAdminAuth, approveVoid, denyVoid, reconcileUnapprovedVoid, setFraudThreshold, setGeofenceConfig, submitStaffOrder, endRoomAsStaffOrder, refreshStaffOrders, refreshStaffMembers, addStaffMember, updateStaffMember, deleteStaffMember,
    refreshEventBookings, addEventBooking, updateEventBooking, deleteEventBooking,
    transferZone, openSplitInterface, splitBill, refreshActivityLogs, refreshVoidRequests,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within StoreProvider");
  return ctx;
}

// helpers
export type GeoResult =
  | { ok: true; lat: number; lng: number }
  | { ok: false; reason: "denied" | "unavailable" | "unsupported" };

// Captures live GPS coords at the exact moment it's called — used right
// when the user clicks Start/End Shift, never cached, since the whole
// point of the geofence is verifying where they are RIGHT NOW.
export function captureGeolocation(): Promise<GeoResult> {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) {
      resolve({ ok: false, reason: "unsupported" });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ ok: true, lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => resolve({ ok: false, reason: err.code === err.PERMISSION_DENIED ? "denied" : "unavailable" }),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  });
}

export function fmtDuration(sec: number) {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}
// Mirrors the backend's computeTimeCost_ exactly (server/lib/rooms.js
// and Code.gs) — every completed rate-mode segment is billed at its
// own frozen rate/duration, only the current (still-running) period
// uses the room's live hourlyRate. Keeping this in sync with the
// backend is what makes the live-displayed running total match the
// actual amount charged at checkout, even after a mid-session mode
// switch.
export function computeTimeCost(room: Room, totalElapsedSec: number): number {
  const segments = room.rateSegments || [];
  let cost = 0;
  let frozenSec = 0;
  segments.forEach((seg) => {
    cost += (seg.durationSec / 3600) * seg.hourlyRate;
    frozenSec += seg.durationSec;
  });
  const currentSegmentSec = Math.max(0, totalElapsedSec - frozenSec);
  cost += (currentSegmentSec / 3600) * (room.hourlyRate || 0);
  return cost;
}
// How much of the total elapsed time belongs to the CURRENT (still
// running) rate-mode period — total minus everything already frozen
// by a prior mode switch. This is what the on-screen timer should
// show after a switch (starting back at zero for the new mode), while
// computeTimeCost above still needs the TOTAL elapsed time to get the
// combined bill right — these are two different numbers used for two
// different purposes, both mirroring the backend exactly.
export function computeCurrentSegmentElapsed(room: Room, totalElapsedSec: number): number {
  const frozenSec = (room.rateSegments || []).reduce((a, seg) => a + seg.durationSec, 0);
  return Math.max(0, totalElapsedSec - frozenSec);
}
// Rounds to exactly 2 decimal places immediately after computation --
// NOT just at display time (fmtMoney below only formats for display,
// it never changes the underlying number). Used on every monetary
// value that feeds into a sum (room time cost, order line costs,
// subtotals) so that individually-displayed amounts always add up
// exactly to the total shown, with no invisible extra floating-point
// digits causing the sum to round differently than the parts.
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Shared trigger condition for the Birthday Booking alert system —
// defined once here so the Dashboard card and the Sidebar badge can
// never drift into checking slightly different things. "Within the
// next 24 hours" is a rolling window from right now, not "today" by
// calendar date (so 11pm tonight through 11pm tomorrow all count,
// not just whatever's left of today) — matches the explicit "within
// the next 24 hours / 1 day" wording. Only Confirmed/Pending bookings
// count; Completed and Cancelled are already resolved and shouldn't
// alert anyone.
export function upcomingBookingAlerts(bookings: EventBooking[]): EventBooking[] {
  const now = Date.now();
  const windowEnd = now + 24 * 60 * 60 * 1000;
  return bookings
    .filter((b) => (b.status === "confirmed" || b.status === "pending") && b.eventAt >= now && b.eventAt <= windowEnd)
    .sort((a, b) => a.eventAt - b.eventAt);
}

export function fmtMoney(n: number) {
  return `EGP ${n.toFixed(2)}`;
}
export function isToday(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}
// Live preview for the dashboard — mirrors the backend's
// bizComputeShiftFinancials_ exactly (server/lib/reconciliation.js and
// Code.gs). Scoped to the ACTIVE SHIFT, not the calendar day — a
// "Business Day" is defined strictly by the shift's own lifecycle, so
// this ignores midnight and calendar dates entirely. InstaPay and Visa
// are deliberately NOT computed here — the admin enters both by hand,
// same as Actual Cash — so only Total Revenue and this shift's
// approved drawer expenses are auto-calculated. Returns zeros with no
// active shift, since there's nothing to reconcile without one.
export function computeShiftFinancials(sessions: Session[], ledger: LedgerEntry[], activeShiftId: string | null) {
  if (!activeShiftId) return { totalRevenue: 0, vatTotal: 0, netSales: 0, expensesTotal: 0 };
  const shiftSessions = sessions.filter((s) => s.shiftId === activeShiftId);
  const totalRevenue = shiftSessions.reduce((a, s) => a + (Number(s.total) || 0), 0);
  const vatTotal = Math.round(shiftSessions.reduce((a, s) => a + (Number(s.vatAmount) || 0), 0) * 100) / 100;
  const netSales = Math.round((totalRevenue - vatTotal) * 100) / 100;
  const expensesTotal = ledger
    .filter((l) => l.status === "approved" && l.paidFromDrawer && l.direction === "outflow" && l.shiftId === activeShiftId)
    .reduce((a, l) => a + (Number(l.amount) || 0), 0);
  return { totalRevenue, vatTotal, netSales, expensesTotal };
}
// Recipe-based unit cost for a menu item: Sum(ingredient qty in recipe
// * that material's last purchase price). stock.unitCost IS the last
// purchase price here — every place on the backend that updates a raw
// material's cost (a new purchase, a supplier invoice, a manual edit)
// always sets unitCost and lastPurchaseCost to the identical value in
// the same write, so there's no separate "lastPurchaseCost" field to
// reach for on this already-computed stock view; this is it. Returns
// 0 for any ingredient whose material can't be found (deleted stock
// item), rather than throwing, so a stale recipe never crashes this.
export function computeMenuItemCost(item: MenuItem, stock: StockItem[]): number {
  return item.ingredients.reduce((total, ing) => {
    const material = stock.find((s) => s.id === ing.stockId);
    return total + ing.qty * (material?.unitCost ?? 0);
  }, 0);
}

// The exact threshold Dashboard's Stock Alerts card has always used —
// extracted here as a shared function so both the Dashboard and the
// POS out-of-stock indicator check the literal same condition,
// instead of two independently-maintained copies of this formula
// that could silently drift apart from each other over time.
export function isLowStock(s: StockItem): boolean {
  const remaining = s.initialStock - s.used;
  return remaining < s.minStock || remaining < s.initialStock * 0.2;
}

// Checks every ingredient a menu item's recipe calls for, in order,
// and returns the first one that's out or below its safety threshold
// — not just whether the item can be made at all, but specifically
// WHICH ingredient is the reason, since that's what the POS badge and
// the Dashboard sync both need to actually show the cashier/admin
// (e.g. "Out of Stock — Missing Sugar"), not just a generic
// yes/no. Returns null when every ingredient is fine.
// Deliberately does NOT reuse isLowStock here. isLowStock's 20%-of-
// lifetime-ever-purchased threshold is a reasonable "time to reorder"
// heuristic for the Dashboard, but it's the wrong question for "can
// this item actually be made right now" — that threshold is 20% of
// EVERY UNIT EVER BOUGHT across the material's whole history, so it
// keeps growing in absolute terms as a café operates longer, even
// though the café's normal day-to-day stock level never changes.
// A well-run café with 500g of coffee beans on hand (plenty for
// dozens more drinks) can still fall below 20% of its own multi-month
// purchase total — which is exactly what caused every item to
// wrongly show Out of Stock after enough real usage accumulated.
// This checks only what actually matters for placing THIS order:
// is there enough of this ingredient left for one more unit.
export function getOutOfStockReason(_item: MenuItem, _stock: StockItem[], _qty = 1): { outOfStock: boolean; missingIngredient: string | null } {
  // POS never blocks or labels an item "Out of Stock" any more -- selling
  // past zero is allowed and tracked as negative (overdrawn) stock.
  return { outOfStock: false, missingIngredient: null };
}

// Negative balance = sold without stock logged. Compared at 2 decimals so
// float dust never counts as "overdrawn".
export function isOverdrawn(s: StockItem): boolean {
  return Math.round((s.initialStock - s.used) * 100) / 100 < 0;
}

// Appends selected modifiers to an order line's display name, exactly
// matching the requested format (e.g. "قهوة تركي دبل - مضبوط"). Used
// everywhere an order line's name is shown to a person — the order
// ticket, the kitchen print, and the receipt — so a modifier
// selection is never silently invisible on any of them.
export function formatOrderLineName(o: { name: string; modifiers?: string[] }): string {
  if (!o.modifiers || o.modifiers.length === 0) return o.name;
  return `${o.name} - ${o.modifiers.join("، ")}`;
}

export interface StaffCartLine {
  menuItemId: string;
  name: string;
  qty: number;
  price: number;
  freeQty: number; // portion of qty covered by today's shift allowance
}

// Previews exactly how bizSubmitStaffOrder_ will price this cart, given
// which allowances this staff member has already claimed this shift.
// Same claim order as the backend: whichever cart line reaches a
// matching item first claims the allowance first, since both read the
// same array in the same order. Never mutates anything — purely a
// read-only preview so the cart can show "free" before the order is
// actually submitted, without ever being able to disagree with what
// gets charged once it is.
export function computeStaffCartPreview(
  items: { menuItemId: string; name: string; qty: number; price: number; staffAllowanceRole?: "tea" | "coffee" | null }[],
  alreadyTeaClaimed: boolean,
  alreadyCoffeeClaimed: boolean,
): { lines: StaffCartLine[]; total: number } {
  let teaClaimed = alreadyTeaClaimed;
  let coffeeClaimed = alreadyCoffeeClaimed;
  let total = 0;
  const lines: StaffCartLine[] = items.map((item) => {
    let freeQty = 0;
    if (item.staffAllowanceRole === "tea" && !teaClaimed) { freeQty = 1; teaClaimed = true; }
    else if (item.staffAllowanceRole === "coffee" && !coffeeClaimed) { freeQty = 1; coffeeClaimed = true; }
    freeQty = Math.min(freeQty, item.qty);
    total += (item.qty - freeQty) * item.price;
    return { ...item, freeQty };
  });
  return { lines, total };
}

export function monthKey(ts: number) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
