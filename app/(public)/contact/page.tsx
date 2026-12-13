import { T } from "@/components/public-language";
import { publicMetadata } from "@/lib/public-metadata";
import { PageHero } from "@/components/page-hero";

export const metadata = publicMetadata(
  "/contact",
  "Contact JWS",
  "Contact Janaza Welfare Society in Kattankudy for assistance and guidance 24 hours a day.",
);

export default function ContactPage() {
  return (
    <>
      <PageHero eyebrow="Contact" title="Reach out when you need support." description="Our team is here to listen and help you understand the next steps." />
      <section className="px-6 py-20">
        <div className="mx-auto grid max-w-6xl gap-8 md:grid-cols-2">
          <div className="rounded-2xl border border-border bg-white p-8">
            <h2 className="text-2xl font-semibold text-foreground"><T text="Contact details" /></h2>
            <dl className="mt-7 space-y-5 text-muted">
              <div><dt className="font-medium text-foreground"><T text="Phone" /></dt><dd className="mt-1"><a href="tel:+94768256424" className="hover:underline">+94 76 825 6424</a></dd></div>
              <div><dt className="font-medium text-foreground"><T text="Email" /></dt><dd className="mt-1"><a href="mailto:jwskattankudy@gmail.com" className="wrap-anywhere hover:underline">jwskattankudy@gmail.com</a></dd></div>
              <div><dt className="font-medium text-foreground"><T text="Availability" /></dt><dd className="mt-1"><T text="24 Hours – 7 Days a Week" /></dd></div>
            </dl>
          </div>
          <div className="rounded-2xl bg-light-background p-8">
            <h2 className="text-2xl font-semibold text-foreground"><T text="Need immediate guidance?" /></h2>
            <p className="mt-4 leading-7 text-muted"><T text="Our team is available 24/7 to provide assistance and guidance. Please contact us whenever you need support." /></p>
          </div>
        </div>
      </section>
    </>
  );
}
