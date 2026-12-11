import type { ReactNode } from "react";
import Image from "next/image";
import { getTranslations } from "next-intl/server";
import { BISUP_WEBSITE, BISUP_WORDMARK_REVERSED } from "@/lib/brand";
import { BisupLogo } from "./bisup-logo";

export async function AuthShell({ children }: { children: ReactNode }) {
  const t = await getTranslations("Brand");

  return (
    <main className="grid min-h-dvh bg-background lg:grid-cols-[minmax(360px,2fr)_3fr]">
      <aside className="bisup-auth-panel relative isolate hidden flex-col justify-between gap-14 overflow-hidden px-10 py-12 text-white lg:flex xl:px-16">
        <Image
          src={BISUP_WORDMARK_REVERSED}
          width={192}
          height={48}
          alt="Bisup"
          unoptimized
        />
        <div className="max-w-md">
          <div className="mb-7 h-1 w-10 rounded-full bg-(--bisup-orange)" aria-hidden="true" />
          <p className="text-4xl leading-tight font-semibold tracking-tight xl:text-5xl">
            {t("authHeading")}
          </p>
          <p className="mt-5 max-w-sm text-base leading-7 text-white/80">
            {t("authDescription")}
          </p>
        </div>
        <a
          href={BISUP_WEBSITE}
          className="w-fit text-sm font-medium text-white/90 underline-offset-4 hover:underline"
        >
          {t("websiteLink")}
        </a>
      </aside>
      <div className="flex min-w-0 flex-col items-center justify-center gap-5 px-5 py-10 sm:px-8">
        <BisupLogo className="lg:hidden" />
        {children}
      </div>
    </main>
  );
}
