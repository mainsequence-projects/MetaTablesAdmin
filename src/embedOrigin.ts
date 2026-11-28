/**
 * Why this build cannot talk to the page that embeds it, or null when nothing shows a mismatch.
 *
 * The platform writes the trusted Command Center origin into the site when it builds it. The embed
 * client posts only to that origin and accepts messages only from it, so a site opened by any other
 * Command Center never connects, and the browser drops the messages without an error the page sees.
 * `ancestorOrigins` (Chrome, Safari) names the real parent; without it, the handshake timeout reports.
 */
export function embedOriginMismatch(trustedOrigin: string, ancestorOrigins: ArrayLike<string> | null | undefined) {
  const parent = ancestorOrigins && ancestorOrigins.length > 0 ? ancestorOrigins[0] : null;
  if (!parent || parent === "null" || parent === trustedOrigin) return null;
  return `This build of MetaTables Admin trusts Command Center at ${trustedOrigin}, but ${parent} opened it. ` +
    "The platform writes that origin into the site when it builds it: correct the platform's Command Center origin, then redeploy the site.";
}
