const BRANDING_MODEL_VERSION = 2;
const DEFAULT_OPERATOR_NAME = 'SICKAS';
const DEFAULT_OPERATOR_LOGO = '/img/sickas-logo.png';
const DEFAULT_PWA_LOGO = '/img/sickas-pwa-512.png';

function text(value, fallback = '') {
  const normalized = String(value == null ? '' : value).trim();
  return normalized || fallback;
}

function enabled(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

function isSickasName(value) {
  return /sickas/i.test(text(value));
}

function sameIdentity(left, right) {
  const normalize = (value) => text(value).toLocaleLowerCase('id-ID').replace(/\s+/g, ' ');
  return Boolean(normalize(left)) && normalize(left) === normalize(right);
}

function relatedIdentity(left, right) {
  const normalize = (value) => text(value)
    .toLocaleLowerCase('id-ID')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  const first = normalize(left);
  const second = normalize(right);
  if (!first || !second) return false;
  if (first === second) return true;
  const shorter = first.length <= second.length ? first : second;
  const longer = first.length > second.length ? first : second;
  return shorter.length >= 16 && longer.includes(shorter) && (shorter.length / longer.length) >= 0.75;
}

function normalizeBrandingSettings(input = {}) {
  const settings = { ...input };
  const alreadyMigrated = Number(settings.branding_model_version || 0) >= BRANDING_MODEL_VERSION;

  if (!alreadyMigrated) {
    const legacyCompanyName = text(settings.company_header);
    const legacyCompanyLegalName = text(settings.company_legal_name);
    const legacyCompanyLogo = text(settings.company_logo_url);
    const partnerWasEnabled = enabled(settings.partner_brand_enabled);
    const legacyCompanyIsSickas = isSickasName(legacyCompanyName);

    const operatorLegalName = text(
      partnerWasEnabled ? settings.partner_legal_name : '',
      legacyCompanyIsSickas ? legacyCompanyLegalName : ''
    );
    const operatorLogo = text(
      partnerWasEnabled ? settings.partner_logo_url : '',
      legacyCompanyIsSickas ? legacyCompanyLogo : DEFAULT_OPERATOR_LOGO
    );
    const providerBrandName = legacyCompanyIsSickas
      ? text(settings.upstream_provider_name)
      : legacyCompanyName;
    const providerLegalName = legacyCompanyIsSickas
      ? text(settings.isp_legal_name)
      : relatedIdentity(legacyCompanyLegalName, operatorLegalName)
        ? providerBrandName
        : text(legacyCompanyLegalName, providerBrandName);
    const providerLogo = legacyCompanyIsSickas
      ? text(settings.support_isp_logo_url)
      : legacyCompanyLogo;

    settings.company_header = DEFAULT_OPERATOR_NAME;
    settings.company_legal_name = operatorLegalName;
    settings.company_logo_url = operatorLogo || DEFAULT_OPERATOR_LOGO;
    settings.pwa_logo_url = isSickasName(settings.pwa_logo_url)
      ? text(settings.pwa_logo_url)
      : DEFAULT_PWA_LOGO;
    settings.isp_brand_enabled = Boolean(providerLegalName || providerBrandName);
    settings.isp_brand_name = providerBrandName;
    settings.isp_legal_name = providerLegalName || providerBrandName;
    settings.isp_logo_url = providerLogo;
    settings.isp_address = text(settings.company_address);
    settings.isp_phone = text(settings.company_phone);
    settings.isp_email = text(settings.company_email);
    settings.isp_document_note = text(settings.isp_document_note);
    settings.branding_model_version = BRANDING_MODEL_VERSION;
    settings.partner_brand_enabled = false;
    settings.support_by_enabled = false;
  }

  settings.company_header = text(settings.company_header, DEFAULT_OPERATOR_NAME);
  settings.company_logo_url = text(settings.company_logo_url, DEFAULT_OPERATOR_LOGO);
  settings.pwa_logo_url = text(settings.pwa_logo_url, DEFAULT_PWA_LOGO);
  settings.branding_model_version = BRANDING_MODEL_VERSION;
  return settings;
}

function resolveBranding(input = {}) {
  const settings = normalizeBrandingSettings(input);
  const providerLegalName = text(settings.isp_legal_name);
  const providerBrandName = text(settings.isp_brand_name, providerLegalName);
  const providerEnabled = enabled(settings.isp_brand_enabled) && Boolean(providerLegalName);

  return {
    version: BRANDING_MODEL_VERSION,
    operator: {
      brandName: text(settings.company_header, DEFAULT_OPERATOR_NAME),
      legalName: text(settings.company_legal_name),
      logoUrl: text(settings.company_logo_url, DEFAULT_OPERATOR_LOGO),
      pwaLogoUrl: text(settings.pwa_logo_url, DEFAULT_PWA_LOGO),
      address: text(settings.company_address),
      phone: text(settings.company_phone),
      email: text(settings.company_email)
    },
    provider: {
      enabled: providerEnabled,
      brandName: providerBrandName,
      legalName: providerLegalName,
      displayName: providerLegalName || providerBrandName,
      logoUrl: text(settings.isp_logo_url),
      address: text(settings.isp_address),
      phone: text(settings.isp_phone),
      email: text(settings.isp_email),
      documentNote: text(settings.isp_document_note)
    }
  };
}

function buildBrandingSnapshot(input = {}) {
  const branding = resolveBranding(input);
  return {
    version: BRANDING_MODEL_VERSION,
    capturedAt: new Date().toISOString(),
    operator: { ...branding.operator },
    provider: { ...branding.provider }
  };
}

function stringifyBrandingSnapshot(input = {}) {
  return JSON.stringify(buildBrandingSnapshot(input));
}

function parseBrandingSnapshot(value, fallbackSettings = {}) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) {}
  return buildBrandingSnapshot(fallbackSettings);
}

function backfillBrandingSnapshots(db, settings = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return { invoices: 0, attempts: 0, repairedInvoices: 0, repairedAttempts: 0 };
  }
  const snapshot = stringifyBrandingSnapshot(settings);
  const currentBranding = resolveBranding(settings);
  let invoices = 0;
  let attempts = 0;
  let repairedInvoices = 0;
  let repairedAttempts = 0;
  try {
    invoices = Number(db.prepare(`
      UPDATE invoices
      SET branding_snapshot_json = ?
      WHERE COALESCE(TRIM(branding_snapshot_json), '') = ''
    `).run(snapshot).changes || 0);
  } catch (_) {}
  try {
    attempts = Number(db.prepare(`
      UPDATE payment_attempts
      SET branding_snapshot_json = ?
      WHERE COALESCE(TRIM(branding_snapshot_json), '') = ''
    `).run(snapshot).changes || 0);
  } catch (_) {}

  const repairSnapshotTable = (tableName) => {
    let repaired = 0;
    try {
      const rows = db.prepare(`SELECT id, branding_snapshot_json FROM ${tableName}`).all();
      const update = db.prepare(`UPDATE ${tableName} SET branding_snapshot_json = ? WHERE id = ?`);
      for (const row of rows) {
        let stored;
        try {
          stored = JSON.parse(String(row.branding_snapshot_json || ''));
        } catch (_) {
          continue;
        }
        const storedOperatorLegal = stored?.operator?.legalName;
        const storedProvider = stored?.provider;
        const matchesIncorrectLegacyShape = storedProvider?.enabled
          && relatedIdentity(storedProvider.legalName, storedOperatorLegal)
          && sameIdentity(storedProvider.brandName, currentBranding.provider.brandName)
          && !sameIdentity(storedProvider.legalName, currentBranding.provider.legalName);
        if (!matchesIncorrectLegacyShape) continue;

        stored.provider.legalName = currentBranding.provider.legalName;
        stored.provider.displayName = currentBranding.provider.displayName;
        update.run(JSON.stringify(stored), row.id);
        repaired += 1;
      }
    } catch (_) {}
    return repaired;
  };

  repairedInvoices = repairSnapshotTable('invoices');
  repairedAttempts = repairSnapshotTable('payment_attempts');
  return { invoices, attempts, repairedInvoices, repairedAttempts };
}

module.exports = {
  BRANDING_MODEL_VERSION,
  DEFAULT_OPERATOR_NAME,
  DEFAULT_OPERATOR_LOGO,
  DEFAULT_PWA_LOGO,
  normalizeBrandingSettings,
  resolveBranding,
  buildBrandingSnapshot,
  stringifyBrandingSnapshot,
  parseBrandingSnapshot,
  backfillBrandingSnapshots
};
