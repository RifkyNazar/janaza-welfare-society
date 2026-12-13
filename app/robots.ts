import type { MetadataRoute } from "next";
import { origin } from "@/lib/public-metadata";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: [
      "/admin", "/supervisor", "/employee", "/api/", "/donation-receipts/",
      "/task-photos/", "/profile-photos/", "/design-preview/",
    ] },
    sitemap: origin + "/sitemap.xml",
  };
}
