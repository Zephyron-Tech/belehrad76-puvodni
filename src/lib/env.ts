/**
 * Proměnné prostředí čtené za běhu (ne při buildu), aby šel stejný Docker image
 * použít s různou konfigurací.
 */
export type GopayMode = "mock" | "sandbox" | "production";

function read(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

export const env = {
  get appUrl() {
    return read("APP_URL", "http://localhost:3000").replace(/\/+$/, "");
  },
  get isProduction() {
    return process.env.NODE_ENV === "production";
  },
  get secureCookies() {
    return this.appUrl.startsWith("https://");
  },
  get primaryHost() {
    return read("PRIMARY_HOST");
  },
  /**
   * Simulovaná brána (mock) jen když je výslovně nastavená, nebo při vývoji.
   * Na produkčním buildu bez GOPAY_MODE se nesmí tiše zapnout simulace – kdokoli by si
   * mohl objednávku „zaplatit“ na testovací stránce. Bez nastavení se tam použije ostrá
   * brána, která bez přihlašovacích údajů GoPay platbu jen odmítne.
   */
  get gopayMode(): GopayMode {
    const mode = read("GOPAY_MODE");
    if (mode === "production" || mode === "sandbox" || mode === "mock") return mode;
    return process.env.NODE_ENV === "production" ? "production" : "mock";
  },
  get gopayGoid() {
    return read("GOPAY_GOID");
  },
  get gopayClientId() {
    return read("GOPAY_CLIENT_ID");
  },
  get gopayClientSecret() {
    return read("GOPAY_CLIENT_SECRET");
  },
  get gopayInstruments() {
    return read("GOPAY_INSTRUMENTS", "PAYMENT_CARD,BANK_ACCOUNT")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  },
  get smtp() {
    return {
      host: read("SMTP_HOST"),
      port: Number(read("SMTP_PORT", "587")),
      user: read("SMTP_USER"),
      password: read("SMTP_PASSWORD"),
      secure: read("SMTP_SECURE") === "true",
    };
  },
  /**
   * SENDING_EMAILS=false vypne odesílání všech e-mailů (např. testování na Vercelu). Bez nastavení = true,
   * kromě lokálního vývoje (`next dev`): tam se e-maily neposílají, dokud není výslovně SENDING_EMAILS=true.
   */
  get sendingEmails() {
    return !/^(false|0|no|off)$/i.test(read("SENDING_EMAILS", process.env.NODE_ENV === "development" ? "false" : "true"));
  },
  /**
   * MAIL_ALLOW_ONLY="a@x.cz,b@y.cz": bezpečnostní pojistka pro testování – e-mail odejde jen na tyto adresy,
   * ostatní příjemci (i v kopii) se vynechají a zalogují. Nenastaveno = bez omezení.
   */
  get mailAllowOnly(): string[] {
    return read("MAIL_ALLOW_ONLY")
      .split(",")
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
  },
  /** PIN webu nastavený prostředím (přebije site.pin z databáze); „off“ = bez PINu. Viz effectivePin. */
  get sitePin() {
    return read("SITE_PIN");
  },
  get mailFrom() {
    return read("MAIL_FROM", "Mistři Evropy 1976 <info@belehrad76.cz>");
  },
  get mailOutboxDir() {
    return read("MAIL_OUTBOX_DIR", ".mail-outbox");
  },
  get cronSecret() {
    return read("CRON_SECRET");
  },
  /** API klíč Zásilkovny pro widget výběru výdejního místa (klientská sekce Zásilkovny → Klientská podpora). */
  get packetaApiKey() {
    return read("PACKETA_API_KEY");
  },
  /** API heslo Zásilkovny (tajné) – zakládání zásilek a tisk štítků z administrace. */
  get packetaApiPassword() {
    return read("PACKETA_API_PASSWORD");
  },
  /**
   * PACKETA_MODE=mock: lokální „figurína“ Zásilkovny pro zkoušení (zásilka dostane falešné číslo, štítek je
   * zkušební PDF). Funguje jen mimo produkci (`next dev`, testy) a nikdy nevolá skutečné API.
   */
  get packetaApiMock() {
    return !this.isProduction && read("PACKETA_MODE").toLowerCase() === "mock";
  },
  /** Zakládání zásilek a štítky jsou k dispozici: buď je API heslo, nebo běží figurína. */
  get packetaReady() {
    return this.packetaApiMock || !!this.packetaApiPassword;
  },
  get packetaApiUrl() {
    return read("PACKETA_API_URL", "https://www.zasilkovna.cz/api/rest");
  },
  /**
   * Bez klíče Zásilkovny nabídne pokladna testovací výdejní místo – jen při vývoji
   * nebo na vývojové verzi (DEV_BASIC_AUTH / DEV_NOINDEX), nikdy na ostré verzi.
   */
  get packetaMock() {
    if (this.packetaApiKey) return false;
    return process.env.NODE_ENV !== "production" || !!read("DEV_BASIC_AUTH") || read("DEV_NOINDEX") === "true";
  },
  get turnstileSiteKey() {
    return read("TURNSTILE_SITE_KEY");
  },
  get turnstileSecretKey() {
    return read("TURNSTILE_SECRET_KEY");
  },
  /**
   * Pojistka čísla účtu pro platby převodem (mimo databázi): platební údaje a QR kód se vydají jen tehdy,
   * když nastavení bank.account v databázi odpovídá tomuto účtu. Změna účtu = změnit i tuto proměnnou.
   */
  get bankAccountLock() {
    return read("BANK_ACCOUNT_LOCK", "303642799/0300");
  },
  /** Kam poslat bezpečnostní upozornění (např. nesouhlasí číslo účtu); víc adres oddělit čárkou. */
  get securityAlertEmail() {
    return read("SECURITY_ALERT_EMAIL", "rychlikjan52@gmail.com, info@belehrad76.cz");
  },
  get ga4Id() {
    return read("GA4_MEASUREMENT_ID");
  },
  get metaPixelId() {
    return read("META_PIXEL_ID");
  },
  get metaCapiToken() {
    return read("META_CAPI_TOKEN");
  },
};
