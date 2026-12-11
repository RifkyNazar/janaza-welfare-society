import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Janaza Welfare Society",
    short_name: "JWS",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#087f23",
    icons: [
      { src: "/images/jws/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/images/jws/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
