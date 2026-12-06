export function isExpiredAdminSession(location: { pathname: string; search: string }): boolean {
  return location.pathname === "/login" && new URLSearchParams(location.search).get("reason") === "session-expired";
}

export function clearSavedAdminSession(): void {
  try {
    window.localStorage.removeItem("hs_session_local");
    window.localStorage.removeItem("hs_user_id_local");
  } catch { /* Storage may be unavailable. */ }
  try {
    for (const key of ["hs_admin_login_otp_id", "hs_admin_login_phone", "hs_admin_setup_user_id"]) window.sessionStorage.removeItem(key);
  } catch { /* Storage may be unavailable. */ }
}
