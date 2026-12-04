const ERRORS: Record<string, string> = {
  invalid_name: "Use letters, digits and spaces for the name.",
  invalid_device: "That Mac is not in the list.",
  invalid_code: "That is not a complete invite code.",
  unknown_device: "That Mac is no longer enrolled.",
  last_device: "The last Mac cannot be revoked.",
  no_free_slot: "Every server slot is taken. Revoke a Mac first.",
  invite_invalid: "The server did not accept this code. It may be expired or already used.",
  setup_required: "This server doesn't manage several Macs.",
  unauthorized: "The server does not accept this Mac. If it was revoked, quit the app, run `social-tunnel leave`, then join again.",
  conflict: "Something changed first, or the server is still applying the Mac order. Wait a moment, refresh and try again.",
  limit: "Too many requests. Wait a minute and try again.",
  unavailable: "The server did not answer. Check the connection and try again.",
  host_key_mismatch: "The server's key is not the one in the code. Do not continue.",
  already_configured: "This Mac is already set up. To join again, run `social-tunnel leave` first.",
  unsafe_directory: "The setup folder on this Mac cannot be used. If an earlier join did not finish, use its code again. Otherwise run `social-tunnel leave`, then join again.",
  running: "Another join is running on this Mac. Wait for it to finish.",
  not_applied: "Saved, but the running tunnel has not switched yet.",
  config_invalid: "The settings file on this Mac has a mistake. See the Status tab.",
  internal: "This Mac could not save the change. Check that its disk is not full.",
  timed_out: "Joining took too long, so it may or may not have worked. Wait a moment: if the Status tab opens, it worked.",
  not_ready: "The server has no domains yet. Add one from another Mac first.",
};

export function deviceErrorText(reason: unknown): string {
  const code = typeof reason === "object" && reason !== null && "code" in reason ? reason.code : null;
  return typeof code === "string" && Object.hasOwn(ERRORS, code) ? ERRORS[code]! : ERRORS.unavailable!;
}
