import Image from "next/image";
import { APP_NAME, BISUP_MARK } from "@/lib/brand";
import { cn } from "@/lib/utils";

export function BisupLogo({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center gap-3", className)}>
      <Image src={BISUP_MARK} width={36} height={36} alt="" unoptimized />
      <span className="text-base font-semibold tracking-tight text-foreground">
        {APP_NAME}
      </span>
    </div>
  );
}
