const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const root = path.resolve(__dirname, '..');
const views = [
  'views/login.ejs',
  'views/ai_knowledge.ejs',
  'views/dashboard.ejs',
  'views/customer_payment_methods.ejs',
  'views/static_qris_payment.ejs',
  'views/doku_payment.ejs',
  'views/admin/doku_review.ejs',
  'views/admin/partials/doku_settings.ejs',
  'views/public_check_billing.ejs',
  'views/admin/print_invoice.ejs',
  'views/admin/customer_requests.ejs',
  'views/admin/backup.ejs',
  'views/admin/olts.ejs',
  'views/admin/settings.ejs',
  'views/admin/monitoring.ejs',
  'views/admin/routers.ejs',
  'views/admin/update.ejs',
  'views/admin/technician_tasks.ejs',
  'views/admin/tickets.ejs',
  'views/admin/support_assistant.ejs',
  'views/admin/ticket_detail.ejs',
  'views/admin/customer_messages.ejs',
  'views/admin/service_operations.ejs',
  'views/collector/login.ejs',
  'views/agent/login.ejs',
  'views/tech/login.ejs'
  ,'views/tech/ticket_detail.ejs'
];

for (const rel of views) {
  const file = path.join(root, rel);
  const src = fs.readFileSync(file, 'utf8');
  ejs.compile(src, { filename: file });
  console.log(`OK ${rel}`);
}

const reportsFile = path.join(root, 'views/admin/reports.ejs');
const reportsHtml = ejs.render(fs.readFileSync(reportsFile, 'utf8'), {
  title: 'Laporan Keuangan', company: 'SICKAS', activePage: 'reports',
  session: { isAdmin: true, adminName: 'Admin QA' }, lang: 'id',
  adminPendingCustomerRequests: 0, adminPendingCollectorApprovals: 0,
  adminPendingTechnicianCustomerRequests: 0, adminPendingSettlementRequests: 0, adminPendingSales: 0,
  t: (_key, fallback) => fallback || '', msg: null,
  filterYear: 2026, filterMonth: 9,
  monthlyData: [{ month: 9, revenue: 150000, paid_amount: 150000, unpaid_amount: 150000, total_invoices: 2, paid_count: 1, unpaid_count: 1, ontime_paid_count: 1, ontime_paid_amount: 150000, late_paid_count: 0, late_paid_amount: 0 }],
  cashMonthlyData: [{ month: 9, customer_payment_amount: 600000, customer_payment_count: 4, arrears_amount: 450000, arrears_count: 3, current_period_amount: 150000, current_period_count: 1, advance_amount: 0, advance_count: 0, other_income_amount: 50000, expense_amount: 100000, cash_net_amount: 750000, agent_deposit_amount: 200000 }],
  chartData: [{ month: 9, operating_income_amount: 650000 }],
  financialRealization: { customer_payment_amount: 600000, customer_payment_count: 4, direct_payment_amount: 600000, direct_payment_count: 4, current_period_amount: 150000, current_period_count: 1, arrears_amount: 450000, arrears_count: 3, advance_amount: 0, advance_count: 0, other_income_amount: 50000, other_income_count: 1, expense_amount: 100000, expense_count: 1, agent_deposit_amount: 200000, agent_deposit_count: 1, cash_in_amount: 850000, cash_net_amount: 750000 },
  paymentReconciliation: { ok: true, issueCount: 0, paidCount: 4 },
  recentPayments: [{ customer_name: 'Pelanggan QA', period_month: 6, period_year: 2026, amount: 150000, paid_by_name: 'Admin QA', paid_at: '2026-09-20 03:00:00' }],
  topUnpaid: [], totalRevenue: 600000, thisMonth: 650000, pendingAmount: 150000, activeCustomers: 1,
  collectionOverview: { totalInvoices: 2, totalAmount: 300000, paidCount: 1, paidAmount: 150000, unpaidCount: 1, unpaidAmount: 150000, ontimePaidCount: 1, ontimePaidAmount: 150000, latePaidCount: 0, latePaidAmount: 0 },
  revenueYearAgent: 0, revenueThisMonthAgent: 0, agentDepositYear: 200000, agentDepositThisMonth: 200000, cashInYear: 850000, cashInThisMonth: 850000
}, { filename: reportsFile });
if (!reportsHtml.includes('Tunggakan Berhasil Ditagih') || !reportsHtml.includes('Realisasi Pembayaran per Bulan')) {
  throw new Error('Financial report cash-basis sections are missing');
}
if (process.env.WRITE_FINANCIAL_REPORT_FIXTURE === '1') {
  fs.writeFileSync(path.join(root, 'public', '__qa-financial-report.html'), reportsHtml, 'utf8');
}
console.log('OK views/admin/reports.ejs (cash-basis financial report)');

const techDashboardFile = path.join(root, 'views/tech/dashboard.ejs');
const techDashboardSrc = fs.readFileSync(techDashboardFile, 'utf8');
ejs.render(techDashboardSrc, {
  title: 'Dashboard Teknisi',
  company: 'ISP',
  activePage: 'dashboard',
  techName: 'Teknisi',
  techNav: { openTickets: 0, myTickets: 0, inProgress: 0, resolved: 0 },
  stats: { inProgress: 0, resolved: 0, taskAssigned: 0, taskDueToday: 0 },
  operationalTasks: [],
  tickets: [],
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techDashboardFile });
console.log('OK views/tech/dashboard.ejs');

const techTasksFile = path.join(root, 'views/tech/tasks.ejs');
const techTasksSrc = fs.readFileSync(techTasksFile, 'utf8');
ejs.render(techTasksSrc, {
  title: 'Job Lapangan',
  company: 'ISP',
  activePage: 'tasks',
  techName: 'Teknisi',
  techNav: { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0 },
  stats: { taskAssigned: 0, taskInProgress: 0, taskDueToday: 0, taskDone: 0 },
  filterStatus: 'all',
  tasks: [],
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techTasksFile });
console.log('OK views/tech/tasks.ejs');

const techCustomersFile = path.join(root, 'views/tech/customers.ejs');
const techCustomersSrc = fs.readFileSync(techCustomersFile, 'utf8');
ejs.render(techCustomersSrc, {
  title: 'Pelanggan',
  company: 'ISP',
  activePage: 'customers',
  techName: 'Teknisi',
  techNav: { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0 },
  operationalTasks: [],
  customers: [],
  search: '',
  filterStatus: '',
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techCustomersFile });
console.log('OK views/tech/customers.ejs');

const techProfileFile = path.join(root, 'views/tech/profile.ejs');
const techProfileSrc = fs.readFileSync(techProfileFile, 'utf8');
ejs.render(techProfileSrc, {
  title: 'Profil Saya',
  company: 'ISP',
  activePage: 'profile',
  techName: 'Budi Teknisi',
  tech: {
    id: 1,
    username: 'budi',
    name: 'Budi Teknisi',
    phone: '081234567890',
    area: 'Area Utara',
    avatar_url: ''
  },
  techNav: { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0, unreadTickets: 0 },
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techProfileFile });
console.log('OK views/tech/profile.ejs');

const techPayrollFile = path.join(root, 'views/tech/payroll.ejs');
const techPayrollSrc = fs.readFileSync(techPayrollFile, 'utf8');
ejs.render(techPayrollSrc, {
  title: 'Gaji Saya',
  company: 'ISP',
  activePage: 'payroll',
  techName: 'Budi Teknisi',
  techNav: { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0, unreadTickets: 0 },
  payrollData: { bounds: { start: '2026-09-07', end: '2026-09-13' }, summary: {}, items: [], payrolls: [] },
  taskTypes: {},
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techPayrollFile });
console.log('OK views/tech/payroll.ejs');

const techPaymentsFile = path.join(root, 'views/tech/payments.ejs');
const techPaymentsSrc = fs.readFileSync(techPaymentsFile, 'utf8');
ejs.render(techPaymentsSrc, {
  title: 'Kas & Setoran',
  company: 'ISP',
  activePage: 'payments',
  techName: 'Budi Teknisi',
  techNav: { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0, unreadTickets: 0 },
  cashState: { heldAmount: 150000, reservedAmount: 0, availableAmount: 150000, openingAmount: 0, collections: [] },
  settlementRequests: [],
  loadError: '',
  msg: null,
  lang: 'id',
  t: (_key, fallback) => fallback || ''
}, { filename: techPaymentsFile });
console.log('OK views/tech/payments.ejs');

const adminPayrollFile = path.join(root, 'views/admin/technician_payroll.ejs');
const adminPayrollSrc = fs.readFileSync(adminPayrollFile, 'utf8');
ejs.render(adminPayrollSrc, {
  title: 'Gaji Teknisi', company: 'ISP', activePage: 'technician_payroll', lang: 'id', session: { isAdmin: true },
  isAdmin: true, taskTypes: {}, rates: [], reviewStatus: 'pending', reviewItems: [], payrollStatus: 'all', payrolls: [],
  selectedPayroll: null, technicians: [], currentWeek: { start: '2026-09-07', end: '2026-09-13' }, currentDate: '2026-09-07',
  paymentMethods: [], msg: null, adminUnreadTickets: 0, adminPendingTechnicianCustomerRequests: 0, adminPendingCustomerRequests: 0,
  adminPendingCollectorApprovals: 0,
  t: (_key, fallback) => fallback || ''
}, { filename: adminPayrollFile });
console.log('OK views/admin/technician_payroll.ejs');

const cashierAdminLocals = {
  company: 'SICKAS', lang: 'id', session: { isCashier: true, cashierId: 7, cashierName: 'Sari', cashierUsername: 'sari' },
  msg: null, adminUnreadTickets: 0, adminPendingTechnicianCustomerRequests: 0,
  adminPendingCustomerRequests: 0, adminPendingCollectorApprovals: 0,
  t: (_key, fallback) => fallback || ''
};
const bookkeepingFile = path.join(root, 'views/admin/bookkeeping.ejs');
const bookkeepingHtml = ejs.render(fs.readFileSync(bookkeepingFile, 'utf8'), {
  ...cashierAdminLocals,
  title: 'Pembukuan', activePage: 'bookkeeping', filterMonth: 9, filterYear: 2026,
  type: '', category: '', search: '', view: 'ledger', categories: { income: [], expense: [] },
  summary: { total_income: 150000, total_expense: 0, income_count: 1, expense_count: 0 },
  dashboard: {}, categoryDetail: null, detailSection: '', detailBucket: '', cashHolder: '',
  cashHolderTransactions: [], cashHolderUnsettledPayments: [], cashHolderUnsettledSummary: {},
  cashHolderReturnUrl: '/admin/bookkeeping', cashLedger: {}, settlementSourceOptions: [],
  settlementSourceKey: '', technicianSettlementRequests: [], totalEntries: 1, currentPage: 1,
  totalPages: 1, pageSize: 20,
  entries: [{
    id: 101, type: 'income', category: 'Pendapatan Lainnya', amount: 150000,
    entry_date: '2026-09-20', description: 'Pemasukan kasir', source_type: 'manual',
    created_by_name: 'Kasir Sari (@sari)', holder_label: 'Kasir Sari (@sari)',
    payment_method: 'cash', status: 'posted', attachment_count: 0, can_edit: true
  }]
}, { filename: bookkeepingFile });
if (!bookkeepingHtml.includes('/admin/bookkeeping/new')) throw new Error('Cashier add bookkeeping action is missing');
if (!bookkeepingHtml.includes('/admin/bookkeeping/101/edit')) throw new Error('Cashier own-entry edit action is missing');
if (bookkeepingHtml.includes('voidBookkeeping(101)')) throw new Error('Cashier must not receive bookkeeping void action');
console.log('OK views/admin/bookkeeping.ejs (cashier ledger)');

const bookkeepingFormFile = path.join(root, 'views/admin/bookkeeping_form.ejs');
const bookkeepingFormHtml = ejs.render(fs.readFileSync(bookkeepingFormFile, 'utf8'), {
  ...cashierAdminLocals,
  title: 'Edit Pembukuan', activePage: 'bookkeeping', categories: { income: ['Pendapatan Lainnya'], expense: ['Operasional'] },
  paymentMethods: [{ value: 'cash', label: 'Cash' }, { value: 'transfer', label: 'Transfer' }],
  formAction: '/admin/bookkeeping/101/update', formMode: 'edit', cashierRestrictedEdit: true,
  formData: {
    id: 101, type: 'income', entry_date: '2026-09-20', amount: '150000', category: 'Pendapatan Lainnya',
    custom_category: '', description: 'Pemasukan kasir', payment_method: 'cash', month: '9', year: '2026'
  },
  attachments: [], attachmentLimits: { maxFiles: 5, maxPdfBytes: 2 * 1024 * 1024 }
}, { filename: bookkeepingFormFile });
if (!bookkeepingFormHtml.includes('Anda hanya mencatat transaksi')) throw new Error('Cashier recorder guidance is missing');
if (!bookkeepingFormHtml.includes('bukan akun kasir')) throw new Error('Cashier/source separation guidance is missing');
if (!bookkeepingFormHtml.includes('readonly')) throw new Error('Cashier correction date must be read-only');
console.log('OK views/admin/bookkeeping_form.ejs (cashier correction)');

for (const populated of [false, true]) {
  const locals = {
    company: 'SICKAS', lang: 'id', session: { isAdmin: true }, msg: null,
    adminUnreadTickets: 0, adminPendingTechnicianCustomerRequests: 0,
    adminPendingCustomerRequests: 0, adminPendingCollectorApprovals: 0,
    t: (_key, fallback) => fallback || '',
    areas: populated ? [
      { id: 1, name: 'Area <QA> dengan nama wilayah yang cukup panjang untuk menguji pembungkusan', code: 'QA-UTARA', notes: 'Catatan area panjang untuk memastikan tampilan tetap rapi pada layar sempit.', sort_order: 1, is_active: 1 },
      { id: 2, name: 'Area Nonaktif', code: '', notes: '', sort_order: 2, is_active: 0 }
    ] : [],
    salesPeople: populated ? [
      { id: 1, name: 'Sales <QA> dengan nama panjang', phone: '081234567890', notes: 'Menangani wilayah utara dan pelanggan usaha.', is_active: 1 },
      { id: 2, name: 'Sales Nonaktif', phone: '', notes: '', is_active: 0 }
    ] : [],
    summary: { unpaid_amount: 1250000, paid_amount: 8750000, unpaid_count: 2, paid_count: 14 },
    filters: { search: '', sales_id: '', status: '' },
    incentives: populated ? [
      { id: 1, customer_name: 'Customer <QA> dengan nama usaha yang sangat panjang', customer_code: 'SCK001', sales_name_snapshot: 'Sales QA Panjang', package_name: 'Internet 100 Mbps Prioritas', amount: 750000, status: 'earned', period_month: 9, period_year: 2026 },
      { id: 2, customer_name: 'Customer paid', customer_code: 'SCK002', sales_name_snapshot: 'Sales QA', package_name: 'Internet 20 Mbps', amount: 500000, status: 'paid', period_month: 8, period_year: 2026, paid_at: '2026-09-16 08:30:00', payment_method: 'transfer', payment_reference: 'TRX-2026-00001', payment_proof_url: '/uploads/test-proof.webp' },
      { id: 3, customer_name: 'Customer menunggu', customer_code: 'SCK003', sales_name_snapshot: 'Sales QA', package_name: 'Internet 10 Mbps', amount: 250000, status: 'waiting_first_payment' },
      { id: 4, customer_name: 'Customer void', customer_code: 'SCK004', sales_name_snapshot: 'Sales Nonaktif', package_name: 'Internet 30 Mbps', amount: 250000, status: 'void', period_month: 7, period_year: 2026 }
    ] : []
  };
  for (const name of ['customer_masters', 'sales_incentives']) {
    const file = path.join(root, 'views/admin', name + '.ejs');
    const html = ejs.render(fs.readFileSync(file, 'utf8'), locals, { filename: file });
    if (html.includes('Area <QA>') || html.includes('Customer <QA>')) throw new Error('Unescaped commercial fixture');
    console.log(`OK views/admin/${name}.ejs (${populated ? 'populated' : 'empty'})`);
  }
}

const collectorDashboardFile = path.join(root, 'views/collector/dashboard.ejs');
const collectorDashboardSrc = fs.readFileSync(collectorDashboardFile, 'utf8');
ejs.render(collectorDashboardSrc, {
  title: 'Dashboard Kolektor',
  company: 'ISP',
  month: 5,
  year: 2026,
  status: 'unpaid',
  search: '',
  scope: '',
  todayDay: 10,
  summary: {
    today_count: 1,
    today_total: 150000,
    unpaid_count: 4,
    unpaid_total: 600000,
    isolir_count: 2,
    isolir_total: 300000,
    multi_customer_count: 1,
    multi_total: 450000
  },
  invoices: [],
  pendingMap: new Map(),
  myReqs: [],
  msg: null,
  lang: 'id'
}, { filename: collectorDashboardFile });
console.log('OK views/collector/dashboard.ejs');
