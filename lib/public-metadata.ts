import type { Metadata } from "next";

export const origin = "https://jwskattankudy.lk";
export const publicPaths = ["/", "/about", "/contact", "/operations", "/request-service", "/services", "/support", "/team", "/vehicles"] as const;

export function publicMetadata(path: typeof publicPaths[number], title: string, description: string): Metadata {
  return {
    title: path === "/" ? { absolute: title } : title,
    description,
    alternates: { canonical: path },
    robots: { index: true, follow: true },
    openGraph: {
      title, description, url: path, siteName: "Janaza Welfare Society",
      images: ["/images/jws/icon-512.png"],
    },
  };
}
