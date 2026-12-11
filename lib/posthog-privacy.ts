const PRIVATE_ROUTES =
  /^\/(?:drafts|proposal\/new|delegates\/(?:register|my-delegation)|security-council\/candidate)(?:\/|$)/;
const PUBLIC_SECTIONS = new Set([
  "delegates",
  "privacy",
  "proposal",
  "proposals",
  "security-council",
  "tos",
]);

export function analyticsPagePath(pathname: string): string | null {
  if (pathname === "/") return "/";
  const section = pathname.split("/")[1];
  return section &&
    PUBLIC_SECTIONS.has(section) &&
    !PRIVATE_ROUTES.test(pathname)
    ? `/${section}`
    : null;
}
