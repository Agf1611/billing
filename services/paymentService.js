/**
 * Service: Integrasi Payment Gateway (Multi-Gateway)
 * Diadaptasi dari alur gembok-simple
 */
const axios = require('axios');
const crypto = require('crypto');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const { normalizePhoneDigits } = require('./phoneService');

/**
 * Generate fallback email based on phone number
 */
function getFallbackEmail(phone) {
  const digits = phone.replace(/\D/g, '');
  return `cust${digits}@sickas.net`;
}

/**
 * Normalize phone number for Payment Gateway
 */
function normalizePhone(phone) {
  return normalizePhoneDigits(phone);
}

function buildTripayMerchantRef(invoice = {}, opts = {}) {
  const requested = String(opts.merchantRef || '').trim().toUpperCase();
  if (/^[A-Z0-9._-]{4,50}$/.test(requested)) return requested;
  const prefix = String(opts.orderPrefix || 'INV').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'INV';
  return `${prefix}-${invoice.id}-${Date.now()}`;
}

/**
 * Tripay: Membuat Transaksi
 */
async function createTripayTransaction(invoice, customer, method = 'QRIS', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  require('./paymentGatewayPolicy').assertSelected(settings, 'tripay');
  const apiKey = settings.tripay_api_key;
  const privateKey = settings.tripay_private_key;
  const merchantCode = settings.tripay_merchant_code;
  const isLive = settings.tripay_mode === 'live' || settings.tripay_mode === 'production';

  if (!apiKey || !privateKey || !merchantCode) {
    throw new Error('Konfigurasi Tripay belum lengkap. Isi API Key, Private Key, dan Merchant Code.');
  }
  
  const baseUrl = isLive 
    ? 'https://tripay.co.id/api/transaction/create' 
    : 'https://tripay.co.id/api-sandbox/transaction/create';

  const merchantRef = buildTripayMerchantRef(invoice, opts);
  const amount = Number(invoice.amount || 0);

  const signature = crypto.createHmac('sha256', privateKey)
    .update(merchantCode + merchantRef + amount)
    .digest('hex');

  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet Periode ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const sku = String(opts.sku || invoice.sku || `ITEM-${invoice.id}`).trim() || `ITEM-${invoice.id}`;
  const callbackPath = String(opts.callbackPath || '/customer/payment/callback');
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  const payload = {
    method: method,
    merchant_ref: merchantRef,
    amount: amount,
    customer_name: customer.name || 'Pelanggan',
    customer_email: email,
    customer_phone: phone,
    order_items: [
      {
        sku: sku,
        name: itemName,
        price: amount,
        quantity: 1
      }
    ],
    signature: signature,
    callback_url: finalAppUrl ? `${finalAppUrl}${callbackPath}` : undefined,
    return_url: finalAppUrl ? `${finalAppUrl}${returnPath}` : undefined
  };

  try {
    const res = await axios.post(baseUrl, payload, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: Math.max(5000, Math.min(30000, Number(process.env.TRIPAY_CREATE_TIMEOUT_MS || 15000) || 15000))
    });
    
    if (res.data && res.data.success) {
      return {
        success: true,
        link: res.data.data.checkout_url,
        reference: res.data.data.reference,
        order_id: merchantRef,
        payload: res.data.data
      };
    }
    throw Object.assign(new Error(res.data.message || 'Gagal membuat transaksi'), { status: res.status });
  } catch (error) {
    const msg = error.response ? JSON.stringify(error.response.data) : error.message;
    logger.error(`[Tripay] Error: ${msg}`);
    throw Object.assign(new Error('Tripay Error: ' + msg), { status: Number(error.response?.status || error.status || 0), code: error.code });
  }
}

/**
 * Midtrans: Membuat Transaksi (Snap)
 */
async function createMidtransTransaction(invoice, customer, method = 'snap', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  require('./paymentGatewayPolicy').assertSelected(settings, 'midtrans');
  const serverKey = settings.midtrans_server_key;
  const isLive = settings.midtrans_mode === 'live' || settings.midtrans_mode === 'production';
  
  if (!serverKey) {
    throw new Error('Midtrans Server Key belum diatur di pengaturan.');
  }

  const baseUrl = isLive
    ? 'https://app.midtrans.com/snap/v1/transactions'
    : 'https://app.sandbox.midtrans.com/snap/v1/transactions';

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = `${prefix}-${invoice.id}-${Date.now()}`;
  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const sku = String(opts.sku || invoice.sku || `ITEM-${invoice.id}`).trim() || `ITEM-${invoice.id}`;
  const returnPath = String(opts.returnPath || '/customer/dashboard');
  
  const payload = {
    transaction_details: {
      order_id: orderId,
      gross_amount: invoice.amount
    },
    customer_details: {
      first_name: customer.name,
      email: email,
      phone: phone
    },
    item_details: [{
      id: sku,
      price: invoice.amount,
      quantity: 1,
      name: itemName
    }]
  };

  // Jika method bukan 'snap', kita batasi pembayarannya
  if (method !== 'snap') {
    const methodMap = {
      'QRIS': ['gopay', 'qris'],
      'MANDIRIVA': ['echannel'],
      'BRIVA': ['bri_va'],
      'BNIVA': ['bni_va'],
      'BCAVA': ['bca_va'],
      'PERMATAVA': ['permata_va']
    };
    if (methodMap[method]) {
      payload.enabled_payments = methodMap[method];
    }
  }

  if (finalAppUrl) {
    payload.callbacks = {
      finish: `${finalAppUrl}${returnPath}`,
      error: `${finalAppUrl}${returnPath}`,
      pending: `${finalAppUrl}${returnPath}`
    };
  }

  const auth = Buffer.from(serverKey + ':').toString('base64');

  try {
    const res = await axios.post(baseUrl, payload, {
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Basic ${auth}`
      }
    });

    return {
      success: true,
      link: res.data.redirect_url,
      reference: res.data.token,
      order_id: orderId,
      payload: res.data
    };
  } catch (error) {
    const msg = error.response ? JSON.stringify(error.response.data) : error.message;
    logger.error('[Midtrans] Error:', msg);
    throw new Error('Midtrans Error: ' + msg);
  }
}

/**
 * Xendit: Membuat Invoice (Checkout Link)
 */
async function createXenditTransaction(invoice, customer, method = 'xendit', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  require('./paymentGatewayPolicy').assertSelected(settings, 'xendit');
  const apiKey = settings.xendit_api_key;
  
  if (!apiKey) {
    throw new Error('Xendit API Key belum diatur di pengaturan.');
  }

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = `${prefix}-${invoice.id}-${Date.now()}`;
  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const description =
    String(opts.description || invoice.description || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet Periode ${invoice.period_month}/${invoice.period_year}`
      : itemName);
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  const payload = {
    external_id: orderId,
    amount: invoice.amount,
    description: description,
    invoice_duration: 86400, // 24 jam
    customer: {
      given_names: customer.name,
      email: email,
      mobile_number: phone
    },
    success_redirect_url: `${finalAppUrl}${returnPath}`,
    failure_redirect_url: `${finalAppUrl}${returnPath}`,
    currency: 'IDR',
    items: [{
      name: itemName,
      quantity: 1,
      price: invoice.amount
    }]
  };

  // Jika user memilih metode spesifik di Xendit
  if (method !== 'xendit') {
    const methodMap = {
      'QRIS': ['QRIS'],
      'MANDIRIVA': ['MANDIRI'],
      'BRIVA': ['BRI'],
      'BNIVA': ['BNI'],
      'BCAVA': ['BCA'],
      'PERMATAVA': ['PERMATA']
    };
    if (methodMap[method]) {
      payload.payment_methods = methodMap[method];
    }
  }

  const auth = Buffer.from(apiKey + ':').toString('base64');

  try {
    const res = await axios.post('https://api.xendit.co/v2/invoices', payload, {
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json'
      }
    });

    return {
      success: true,
      link: res.data.invoice_url,
      reference: res.data.id,
      order_id: orderId,
      payload: res.data
    };
  } catch (error) {
    const msg = error.response ? JSON.stringify(error.response.data) : error.message;
    logger.error('[Xendit] Error:', msg);
    throw new Error('Xendit Error: ' + msg);
  }
}

/**
 * Duitku: Membuat Transaksi (Checkout Link via Inquiry)
 */
async function createDuitkuTransaction(invoice, customer, method = 'duitku', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  require('./paymentGatewayPolicy').assertSelected(settings, 'duitku');
  const merchantCode = settings.duitku_merchant_code;
  const apiKey = settings.duitku_api_key;
  const isLive = settings.duitku_mode === 'live' || settings.duitku_mode === 'production';
  
  if (!merchantCode || !apiKey) {
    throw new Error('Duitku Merchant Code atau API Key belum diatur.');
  }

  const baseUrl = isLive 
    ? 'https://passport.duitku.com/webapi/api/merchant/v2/inquiry'
    : 'https://passport-sandbox.duitku.com/webapi/api/merchant/v2/inquiry';

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = `${prefix}-${invoice.id}-${Date.now()}`;
  const amount = Number(invoice.amount || 0);
  const finalAppUrl = appUrl || settings.app_url || '';
  const productDetails =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const callbackPath = String(opts.callbackPath || '/customer/payment/callback');
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  // Signature: md5(merchantCode + merchantOrderId + paymentAmount + apiKey)
  const signature = crypto.createHash('md5')
    .update(merchantCode + orderId + amount + apiKey)
    .digest('hex');

  const payload = {
    merchantCode,
    paymentAmount: amount,
    merchantOrderId: orderId,
    productDetails: productDetails,
    email: customer.email || getFallbackEmail(customer.phone),
    phoneNumber: normalizePhone(customer.phone),
    customerVaName: customer.name,
    callbackUrl: `${finalAppUrl}${callbackPath}`,
    returnUrl: `${finalAppUrl}${returnPath}`,
    signature,
    expiryPeriod: 1440 // 24 jam
  };

  // Jika user memilih metode spesifik di Duitku
  if (method !== 'duitku') {
    const methodMap = {
      'QRIS': 'DQ',
      'MANDIRIVA': 'M2',
      'BRIVA': 'BR',
      'BNIVA': 'I1',
      'BCAVA': 'BC',
      'PERMATAVA': 'BT'
    };
    if (methodMap[method]) {
      payload.paymentMethod = methodMap[method];
    }
  }

  try {
    const res = await axios.post(baseUrl, payload);
    if (res.data && res.data.paymentUrl) {
      return {
        success: true,
        link: res.data.paymentUrl,
        reference: res.data.reference || orderId,
        order_id: orderId,
        payload: res.data
      };
    }
    throw new Error(res.data.statusMessage || 'Gagal mendapatkan payment URL dari Duitku');
  } catch (error) {
    const msg = error.response ? JSON.stringify(error.response.data) : error.message;
    logger.error('[Duitku] Error:', msg);
    throw new Error('Duitku Error: ' + msg);
  }
}

/**
 * Verifikasi Webhook Signature (Tripay)
 */
function verifyTripayWebhook(jsonBody, signature, privateKey) {
  const callbackSignature = crypto.createHmac('sha256', privateKey)
    .update(jsonBody)
    .digest('hex');
  return callbackSignature === signature;
}

/**
 * Verifikasi Webhook Signature (Midtrans)
 */
function verifyMidtransWebhook(body, serverKey) {
  const { order_id, status_code, gross_amount, signature_key } = body;
  const hash = crypto.createHash('sha512')
    .update(order_id + status_code + gross_amount + serverKey)
    .digest('hex');
  return hash === signature_key;
}

/**
 * Verifikasi Webhook Signature (Duitku)
 */
function verifyDuitkuWebhook(body, apiKey) {
  const { merchantCode, amount, merchantOrderId, signature } = body;
  const hash = crypto.createHash('md5')
    .update(merchantCode + amount + merchantOrderId + apiKey)
    .digest('hex');
  return hash === signature;
}

/**
 * Tripay: Mendapatkan Daftar Metode Pembayaran Aktif
 */
async function getTripayChannels() {
  const settings = getSettingsWithCache();
  const apiKey = settings.tripay_api_key;
  const isLive = settings.tripay_mode === 'live' || settings.tripay_mode === 'production';
  if (!apiKey) return [];
  
  const baseUrl = isLive 
    ? 'https://tripay.co.id/api/merchant/payment-channel' 
    : 'https://tripay.co.id/api-sandbox/merchant/payment-channel';
  const timeoutMs = Math.max(1000, Math.min(15000, Number(process.env.TRIPAY_CHANNEL_TIMEOUT_MS || 1800) || 1800));

  try {
    const res = await axios.get(baseUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: timeoutMs
    });
    return res.data.success ? res.data.data : [];
  } catch (error) {
    const detail = error.response?.data ? JSON.stringify(error.response.data) : (error.message || String(error));
    logger.warn(`[Tripay] Gagal ambil channel dalam ${timeoutMs}ms: ${detail}`);
    return [];
  }
}

function normalizeProviderStatus(value, gateway = '') {
  const status = String(value || '').trim().toUpperCase();
  const provider = String(gateway || '').trim().toLowerCase();
  if (['PAID', 'SUCCESS', 'SETTLED', 'SETTLEMENT', 'CAPTURE', 'COMPLETED', '00'].includes(status)) return 'paid';
  if (['EXPIRED', 'EXPIRE'].includes(status)) return 'expired';
  if (['FAILED', 'FAILURE', 'DENY', 'DENIED', 'CANCEL', 'CANCELLED', 'CANCELED', 'REFUND', 'REFUNDED'].includes(status)) return 'failed';
  if (['UNPAID', 'PENDING', 'ACTIVE', 'WAITING', '201', '01'].includes(status)) return 'pending';
  if (provider === 'midtrans' && status === 'AUTHORIZE') return 'pending';
  return 'unknown';
}

async function reconcileTripayTransaction(attempt, settings) {
  const apiKey = String(settings.tripay_api_key || '').trim();
  const reference = String(attempt.reference || '').trim();
  if (!apiKey || !reference) throw new Error('Referensi Tripay belum tersedia.');
  const isLive = settings.tripay_mode === 'live' || settings.tripay_mode === 'production';
  const baseUrl = isLive
    ? 'https://tripay.co.id/api/transaction/detail'
    : 'https://tripay.co.id/api-sandbox/transaction/detail';
  const response = await axios.get(baseUrl, {
    params: { reference },
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 12000
  });
  if (!response.data?.success) throw new Error(response.data?.message || 'Status Tripay tidak tersedia.');
  return {
    status: normalizeProviderStatus(response.data?.data?.status, 'tripay'),
    rawStatus: String(response.data?.data?.status || ''),
    payload: response.data?.data || null
  };
}

async function reconcileMidtransTransaction(attempt, settings) {
  const serverKey = String(settings.midtrans_server_key || '').trim();
  const orderId = String(attempt.order_id || '').trim();
  if (!serverKey || !orderId) throw new Error('Order ID Midtrans belum tersedia.');
  const isLive = settings.midtrans_mode === 'live' || settings.midtrans_mode === 'production';
  const baseUrl = isLive ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
  const auth = Buffer.from(`${serverKey}:`).toString('base64');
  const response = await axios.get(`${baseUrl}/v2/${encodeURIComponent(orderId)}/status`, {
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    timeout: 12000
  });
  const transactionStatus = String(response.data?.transaction_status || '').toLowerCase();
  const fraudStatus = String(response.data?.fraud_status || '').toLowerCase();
  let normalizedStatus = normalizeProviderStatus(transactionStatus, 'midtrans');
  if (transactionStatus === 'capture' && fraudStatus && fraudStatus !== 'accept') {
    normalizedStatus = fraudStatus === 'deny' ? 'failed' : 'pending';
  }
  return {
    status: normalizedStatus,
    rawStatus: String(response.data?.transaction_status || ''),
    payload: response.data || null
  };
}

async function reconcileXenditTransaction(attempt, settings) {
  const apiKey = String(settings.xendit_api_key || '').trim();
  const invoiceId = String(attempt.reference || '').trim();
  if (!apiKey || !invoiceId) throw new Error('Referensi Xendit belum tersedia.');
  const auth = Buffer.from(`${apiKey}:`).toString('base64');
  const response = await axios.get(`https://api.xendit.co/v2/invoices/${encodeURIComponent(invoiceId)}`, {
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    timeout: 12000
  });
  return {
    status: normalizeProviderStatus(response.data?.status, 'xendit'),
    rawStatus: String(response.data?.status || ''),
    payload: response.data || null
  };
}

async function reconcileDuitkuTransaction(attempt, settings) {
  const merchantCode = String(settings.duitku_merchant_code || '').trim();
  const apiKey = String(settings.duitku_api_key || '').trim();
  const orderId = String(attempt.order_id || '').trim();
  if (!merchantCode || !apiKey || !orderId) throw new Error('Referensi Duitku belum tersedia.');
  const isLive = settings.duitku_mode === 'live' || settings.duitku_mode === 'production';
  const baseUrl = isLive
    ? 'https://passport.duitku.com/webapi/api/merchant/transactionStatus'
    : 'https://passport-sandbox.duitku.com/webapi/api/merchant/transactionStatus';
  const signature = crypto.createHash('md5').update(merchantCode + orderId + apiKey).digest('hex');
  const response = await axios.post(baseUrl, {
    merchantCode,
    merchantOrderId: orderId,
    signature
  }, { timeout: 12000 });
  return {
    status: normalizeProviderStatus(response.data?.statusCode, 'duitku'),
    rawStatus: String(response.data?.statusCode || ''),
    payload: response.data || null
  };
}

async function reconcileGatewayTransaction(attempt = {}) {
  const settings = getSettingsWithCache();
  const gateway = String(attempt.gateway || '').trim().toLowerCase();
  if (gateway === 'tripay') return reconcileTripayTransaction(attempt, settings);
  if (gateway === 'midtrans') return reconcileMidtransTransaction(attempt, settings);
  if (gateway === 'xendit') return reconcileXenditTransaction(attempt, settings);
  if (gateway === 'duitku') return reconcileDuitkuTransaction(attempt, settings);
  if (gateway === 'manual' || gateway === 'static') {
    return { status: 'pending', rawStatus: 'MANUAL', payload: null };
  }
  throw new Error('Gateway transaksi tidak didukung untuk pengecekan langsung.');
}

module.exports = {
  createTripayTransaction,
  createMidtransTransaction,
  createXenditTransaction,
  createDuitkuTransaction,
  getTripayChannels,
  verifyTripayWebhook,
  verifyMidtransWebhook,
  verifyDuitkuWebhook,
  getFallbackEmail,
  buildTripayMerchantRef,
  normalizeProviderStatus,
  reconcileGatewayTransaction
};
