"use client";

import { useEffect, useState, useTransition } from "react";
import Image from "next/image";
import { ImageUp, Loader2 } from "lucide-react";
import { CHECKERBOARD } from "@/components/DialogImagePicker";
import ZoneUpload from "@/components/ZoneUpload";
import { Button } from "@/components/ui/button";
import { formatDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { IMAGE_TYPES, IMAGE_TYPE_ERROR, fetchImages, uploadImageFile } from "@/lib/upload-image";
import { useFileDrop } from "@/lib/use-file-drop";

// The whole page takes drops and pastes, so a file let go next to the zone isn't opened by the browser.
export default function GridMedia({ firstPage }) {
	const [images, setImages] = useState(firstPage.images);
	const [nextCursor, setNextCursor] = useState(firstPage.nextCursor);
	const [upload, setUpload] = useState(null);
	const [isLoadingMore, startLoadingMore] = useTransition();
	const { isDragging, dropProps } = useFileDrop({
		accept: IMAGE_TYPES,
		onFile: uploadFile,
		onReject: () => toast.error(IMAGE_TYPE_ERROR),
	});

	useEffect(() => () => upload?.previewUrl && URL.revokeObjectURL(upload.previewUrl), [upload]);

	async function uploadFile(file) {
		if (upload) return;
		setUpload({ previewUrl: IMAGE_TYPES.includes(file.type) ? URL.createObjectURL(file) : null });
		try {
			const { url } = await uploadImageFile(file);
			setImages((current) => [{ id: url, url, createdAt: new Date().toISOString() }, ...current]);
		} catch (error) {
			toast.error(error.message);
		}
		setUpload(null);
	}

	function paste(event) {
		const [file] = event.clipboardData.files;
		if (!file) return;
		event.preventDefault();
		uploadFile(file);
	}

	function loadMore() {
		startLoadingMore(async () => {
			try {
				const page = await fetchImages(nextCursor);
				setImages((current) => [...current, ...page.images]);
				setNextCursor(page.nextCursor);
			} catch (error) {
				toast.error(error.message);
			}
		});
	}

	async function copy(url) {
		await navigator.clipboard.writeText(url);
		toast.success("Link copied");
	}

	return (
		<div {...dropProps} onPaste={paste} className="flex flex-col gap-6 animate-enter">
			<ZoneUpload
				icon={ImageUp}
				title="Drop an image here or click to upload"
				hint="PNG, JPEG, GIF or WebP under 4 MB. Pasting works too."
				accept={IMAGE_TYPES}
				isDragging={isDragging}
				isBusy={Boolean(upload)}
				onFile={uploadFile}
				className="h-36"
			>
				{upload && (
					<>
						{upload.previewUrl && (
							<Image src={upload.previewUrl} alt="" fill unoptimized sizes="100vw" className="object-contain p-3 opacity-30" />
						)}
						<Loader2 className="relative size-5 animate-spin" />
						<span className="relative text-sm font-medium">Uploading…</span>
					</>
				)}
			</ZoneUpload>

			{images.length === 0 ? (
				<p className="py-8 text-center text-sm text-muted-foreground">No images yet</p>
			) : (
				<ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
					{images.map((image) => (
						<li key={image.id} className="flex flex-col gap-1.5">
							<button
								type="button"
								aria-label={`Copy the link of the image uploaded ${formatDate(image.createdAt)}`}
								title="Copy link"
								onClick={() => copy(image.url)}
								style={CHECKERBOARD}
								className="group relative block aspect-square w-full overflow-hidden rounded-lg shadow-border outline-none transition-[box-shadow,scale] duration-150 ease-out hover:shadow-border-hover focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.97]"
							>
								<Image
									src={image.url}
									alt=""
									fill
									unoptimized
									sizes="240px"
									loading="lazy"
									className="object-cover transition-transform duration-300 ease-out group-hover:scale-[1.04]"
								/>
							</button>
							<span className="text-xs text-muted-foreground">{formatDate(image.createdAt)}</span>
						</li>
					))}
				</ul>
			)}

			{nextCursor && (
				<div className="flex justify-center">
					<Button type="button" variant="ghost" size="sm" onClick={loadMore} disabled={isLoadingMore}>
						{isLoadingMore && <Loader2 data-icon="inline-start" className="animate-spin" />}
						Show more
					</Button>
				</div>
			)}
		</div>
	);
}
