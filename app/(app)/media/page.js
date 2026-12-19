import GridMedia from "@/components/GridMedia";
import HeaderPage from "@/components/HeaderPage";
import { runAction } from "@/lib/actions/run-action";
import { getSelectedNewsletter } from "@/lib/selected-newsletter";

export const metadata = { title: "Media" };

// The account's images, the same library as the editor's image picker: a team member's go in the owner's.
export default async function MediaPage() {
	const { user, account } = await getSelectedNewsletter();
	const firstPage = await runAction("list_images", { account, user, input: {}, via: "dashboard" });

	return (
		<>
			<HeaderPage title="Media" />
			<GridMedia firstPage={firstPage} />
		</>
	);
}
