import { choosePlan } from "@/app/(account)/billing/actions";
import ButtonSubmit from "@/components/ButtonSubmit";
import LinkHelp from "@/components/LinkHelp";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/format";
import { getPrice } from "@/lib/plans";

// The plans for accounts sending with their own Amazon SES (lib/plans.js OWN_SES_PLANS), under the usual ones on the
// billing page. current: the account's plan id.
export default function CardOwnSesPlans({ plans, current, stagger = 2 }) {
	if (plans.length === 0) return null;
	return (
		<section style={{ "--stagger": stagger }} className="flex flex-col gap-3 animate-enter">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="text-sm font-medium text-muted-foreground">With your own Amazon SES</h2>
				<LinkHelp article="own-amazon-ses" className="text-xs" />
			</div>
			<div className="grid gap-px overflow-hidden rounded-xl bg-border/60 shadow-border sm:grid-cols-3">
				{plans.map((plan) => (
					<form key={plan.id} action={choosePlan} className="flex flex-col gap-3 bg-card p-4">
						<input type="hidden" name="plan" value={plan.id} />
						<input type="hidden" name="interval" value="month" />
						<div>
							<p className="font-medium">{plan.name}</p>
							<p className="text-sm text-muted-foreground tabular-nums">
								${getPrice(plan, "month")} a month, up to {formatNumber(plan.subscribers)} subscribers
							</p>
						</div>
						<div className="self-start">
							{plan.id === current ? (
								<Button type="button" variant="outline" size="sm" disabled>
									Current plan
								</Button>
							) : (
								<ButtonSubmit variant="outline" size="sm">
									Choose
								</ButtonSubmit>
							)}
						</div>
					</form>
				))}
			</div>
		</section>
	);
}
