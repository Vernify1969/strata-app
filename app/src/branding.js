/** Single place for product name and subtitle (screens, emails, page titles). */
export const APP_NAME = "TaskSpeck Strata";
export const APP_SUBTITLE = "Maintenance Management";

export function appBranding() {
  return { appName: APP_NAME, appSubtitle: APP_SUBTITLE };
}

export function pageTitle(section = "") {
  const part = String(section || "").trim();
  return part ? `${part} · ${APP_NAME}` : APP_NAME;
}

export function defaultSmtpFrom(email = "notices@example.com") {
  return `${APP_NAME} <${email}>`;
}

export function verifyEmailSubject() {
  return `Confirm your ${APP_NAME} email`;
}

export function resetPasswordSubject() {
  return `Reset your ${APP_NAME} password`;
}

export function verifyEmailText(link) {
  return `Confirm your email for ${APP_NAME} by opening this link within 24 hours:\n${link}\n\nIf you did not create an account, ignore this email.`;
}

export function resetPasswordText(link) {
  return `Reset your ${APP_NAME} password by opening this link within 1 hour:\n${link}\n\nIf you did not ask for this, ignore this email.`;
}