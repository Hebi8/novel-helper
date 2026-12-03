import { useEffect, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import type { ListedBook, OpenResult } from '../../shared/api';
import { zh } from '../../shared/strings';
export function Welcome({
	ready = false,
	recent,
	initialICloudBooks = [],
	result,
	open,
	dismiss,
}: {
	ready?: boolean;
	recent: ListedBook[];
	initialICloudBooks?: ListedBook[];
	result?: OpenResult;
	open(root?: string, selected?: boolean): void;
	dismiss(): void;
}) {
	const isIos = window.novelPlatform === 'ios';
	const [icloudBooks, setICloudBooks] = useState<ListedBook[]>(initialICloudBooks);
	const [localBooks, setLocalBooks] = useState<ListedBook[]>([]);
	useEffect(() => {
		setICloudBooks(initialICloudBooks);
	}, [initialICloudBooks]);
	useEffect(() => {
		if (!ready || !isIos || !window.novelMobile) {
			return;
		}
		let alive = true;
		void window.novelMobile.listLocalBooks().then((books) => {
			if (alive) {
				setLocalBooks(books);
			}
		});
		return () => {
			alive = false;
		};
	}, [ready, isIos]);
	useEffect(() => {
		if (!ready) {
			return;
		}
		let alive = true;
		const unsubscribe = window.novel.book.onICloudChanged((books) => {
			if (alive) {
				setICloudBooks(books);
			}
		});
		void window.novel.book.watchICloud().then((books) => {
			if (alive) {
				setICloudBooks(books);
			}
		});
		return () => {
			alive = false;
			unsubscribe();
			window.novel.book.unwatchICloud();
		};
	}, [ready]);
	return (
		<main className="welcome">
			<h1>{zh.app}</h1>
			{result?.kind === 'error' ? (
				<p role="alert">
					{errorMessage(result.message)}
					<button onClick={dismiss}>{zh.dismiss}</button>
				</p>
			) : null}
			<button className="open-folder" onClick={() => open()}>
				{zh.openFolder}
			</button>
			<button
				className="open-folder"
				onClick={() => {
					if (isIos && window.novelMobile) {
						window.novelMobile.openNewBookSheet();
					} else {
						open();
					}
				}}
			>
				{zh.newBook}
			</button>
			<button
				type="button"
				className="open-folder"
				onClick={() => {
					void window.novel.settings.open();
				}}
			>
				{zh.settings}
			</button>
			{recent.length ? (
				<section aria-label={zh.recent}>
					<h2>{zh.recent}</h2>
					{recent.map((item) => (
						<button key={item.root} onClick={() => open(item.root)}>
							{item.name}
						</button>
					))}
				</section>
			) : null}
			{icloudBooks.length ? (
				<section aria-label={zh.icloudBooks}>
					<h2>{zh.icloudBooks}</h2>
					{icloudBooks.map((item) => (
						<button key={item.root} onClick={() => open(item.root)}>
							{item.name}
						</button>
					))}
				</section>
			) : null}
			{isIos && localBooks.length ? (
				<section aria-label={zh.localBooks}>
					<h2>{zh.localBooks}</h2>
					{localBooks.map((item) => (
						<button key={item.root} onClick={() => open(item.root)}>
							{item.name}
						</button>
					))}
				</section>
			) : null}
			{result?.kind === 'choices' ? (
				<section>
					<h2>{zh.chooseStory}</h2>
					{result.roots.map((root) => (
						<button key={root} onClick={() => open(root, true)}>
							{root}
						</button>
					))}
				</section>
			) : result?.kind === 'empty' ? (
				<p>{zh.empty}</p>
			) : null}
		</main>
	);
}
