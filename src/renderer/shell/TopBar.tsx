import { useState } from 'react';
import { SplitButton, FindButton } from '../reference/ReferenceTools';
import { TreeMenu } from '../scaffold/TreeMenu';
import { zh } from '../../shared/strings';
export function TopBar({
	name,
	canSaveToICloud = false,
	savingToICloud = false,
	saveToICloud,
	manualContinue,
	quickOpen,
	searchBook,
	toggleFocus,
	openSnapshots,
	left,
	right,
}: {
	name?: string;
	canSaveToICloud?: boolean;
	savingToICloud?: boolean;
	saveToICloud?(): void;
	manualContinue?(): void;
	quickOpen(): void;
	searchBook(): void;
	toggleFocus(): void;
	openSnapshots(): void;
	left(): void;
	right(): void;
}) {
	const [menu, setMenu] = useState<{ x: number; y: number }>();
	const showManualContinue = Boolean(
		manualContinue && typeof window !== 'undefined' && (window.novelPlatform === 'ios' || window.matchMedia?.('(pointer: coarse)').matches),
	);
	return (
		<header className="topbar">
			<button type="button" aria-label={zh.left} title={zh.left} onClick={left}>
				<PanelIcon />
			</button>
			<SplitButton />
			{name && canSaveToICloud && saveToICloud ? (
				<button
					type="button"
					className="topbar-book"
					disabled={savingToICloud}
					aria-haspopup="menu"
					aria-expanded={Boolean(menu && !savingToICloud)}
					onClick={(event) => {
						const rect = event.currentTarget.getBoundingClientRect();
						setMenu({ x: rect.left, y: rect.bottom + 4 });
					}}
				>
					<strong>{name}</strong>
					<span className="topbar-caret" aria-hidden="true">
						▾
					</span>
				</button>
			) : (
				<strong>{name ?? zh.app}</strong>
			)}
			{menu && !savingToICloud && name && canSaveToICloud && saveToICloud ? (
				<TreeMenu
					x={menu.x}
					y={menu.y}
					label={name}
					close={() => setMenu(undefined)}
					actions={[{ label: zh.saveToICloud, run: saveToICloud }]}
				/>
			) : null}
			<span className="grow" />
			{showManualContinue ? (
				<button
					type="button"
					className="topbar-continue"
					aria-label={zh.manualContinue}
					title={zh.manualContinue}
					disabled={!name}
					onPointerDown={(event) => event.preventDefault()}
					onMouseDown={(event) => event.preventDefault()}
					onClick={manualContinue}
				>
					{zh.manualContinue}
				</button>
			) : null}
			<button type="button" aria-label={zh.quickOpen} title={zh.quickOpen} disabled={!name} onClick={quickOpen}>
				<svg
					width="18"
					height="18"
					viewBox="0 0 20 20"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M4 6.5l3 3-3 3M9.5 6.5h6.5M9.5 10h6.5M4 15.5h12" />
				</svg>
			</button>
			<button type="button" aria-label={zh.searchBook} title={zh.searchBook} disabled={!name} onClick={searchBook}>
				<svg
					width="18"
					height="18"
					viewBox="0 0 20 20"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h4L10 4.75h5.5A1.5 1.5 0 0 1 17 6.25V9M3 4.5v10A1.5 1.5 0 0 0 4.5 16H9" />
					<circle cx="13.5" cy="13" r="2.75" />
					<path d="m15.5 15 2 2" />
				</svg>
			</button>
			<button type="button" aria-label={zh.assistantSnapshots} title={zh.assistantSnapshots} disabled={!name} onClick={openSnapshots}>
				<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
					<path d="M4 5.5h12v11H4zM6 3h8M2 9V7a7.5 7.5 0 1 1 0 6M2 9h4" />
				</svg>
			</button>
			<FindButton />
			<button type="button" aria-label={zh.focus} title={zh.focus} disabled={!name} onClick={toggleFocus}>
				<svg
					width="18"
					height="18"
					viewBox="0 0 20 20"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M4 7.5V4h3.5M16 7.5V4h-3.5M4 12.5V16h3.5M16 12.5V16h-3.5" />
				</svg>
			</button>
			<button
				type="button"
				aria-label={zh.settings}
				title={zh.settings}
				onClick={() => {
					void window.novel.settings.open();
				}}
			>
				<svg
					width="18"
					height="18"
					viewBox="0 0 20 20"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M10.18 2h-.36a1.6 1.6 0 0 0-1.6 1.6v.14a1.6 1.6 0 0 1-.8 1.38l-.34.2a1.6 1.6 0 0 1-1.6 0l-.12-.06a1.6 1.6 0 0 0-2.18.58l-.18.3a1.6 1.6 0 0 0 .58 2.18l.12.08a1.6 1.6 0 0 1 .8 1.38v.42a1.6 1.6 0 0 1-.8 1.38l-.12.08a1.6 1.6 0 0 0-.58 2.18l.18.3a1.6 1.6 0 0 0 2.18.58l.12-.06a1.6 1.6 0 0 1 1.6 0l.34.2a1.6 1.6 0 0 1 .8 1.38V16.4a1.6 1.6 0 0 0 1.6 1.6h.36a1.6 1.6 0 0 0 1.6-1.6v-.14a1.6 1.6 0 0 1 .8-1.38l.34-.2a1.6 1.6 0 0 1 1.6 0l.12.06a1.6 1.6 0 0 0 2.18-.58l.18-.3a1.6 1.6 0 0 0-.58-2.18l-.12-.08a1.6 1.6 0 0 1-.8-1.38v-.42a1.6 1.6 0 0 1 .8-1.38l.12-.08a1.6 1.6 0 0 0 .58-2.18l-.18-.3a1.6 1.6 0 0 0-2.18-.58l-.12.06a1.6 1.6 0 0 1-1.6 0l-.34-.2a1.6 1.6 0 0 1-.8-1.38V3.6a1.6 1.6 0 0 0-1.6-1.6z" />
					<circle cx="10" cy="10" r="2.5" />
				</svg>
			</button>
			<button type="button" aria-label={zh.right} title={zh.right} onClick={right}>
				<PanelIcon right />
			</button>
		</header>
	);
}
function PanelIcon({ right = false }: { right?: boolean }) {
	return (
		<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
			<rect x="2.5" y="3.5" width="15" height="13" rx="2" />
			<path d={`M${right ? 12.5 : 7.5} 3.5v13`} />
		</svg>
	);
}
