import { cn } from "@/lib/utils";

// A pointer in two facets, its tail shaded. The share images draw the same shapes, so they import these.
export const LOGO_VIEWBOX = "11 9 45 45";
export const LOGO_FACETS = { upper: "M18 12 18 46 26 38.5 32.5 37 44 37Z", lower: "M26 38.5 32 51 38 48 32.5 37Z" };
export const LOGO_SHADE = 0.35;

export default function LogoClicksender({ className }) {
	return (
		<svg viewBox={LOGO_VIEWBOX} aria-hidden="true" className={cn("size-6 shrink-0 text-foreground", className)}>
			<path d={LOGO_FACETS.upper} fill="currentColor" />
			<path d={LOGO_FACETS.lower} fill="currentColor" fillOpacity={LOGO_SHADE} />
		</svg>
	);
}
