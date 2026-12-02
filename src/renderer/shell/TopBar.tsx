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
	openSnapshots,
	left,
	right,
}: {
	name?: string;
	canSaveToICloud?: boolean;
	savingToICloud?: boolean;
	saveToICloud?(): void;
	manualContinue?(): void;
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
			<button aria-label={zh.left} onClick={left}>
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
					disabled={!name}
					onPointerDown={(event) => event.preventDefault()}
					onMouseDown={(event) => event.preventDefault()}
					onClick={manualContinue}
				>
					{zh.manualContinue}
				</button>
			) : null}
			<button aria-label={zh.assistantSnapshots} disabled={!name} onClick={openSnapshots}>
				<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
					<path d="M4 5.5h12v11H4zM6 3h8M2 9V7a7.5 7.5 0 1 1 0 6M2 9h4" />
				</svg>
			</button>
			<FindButton />
			<button
				aria-label={zh.settings}
				onClick={() => {
					void window.novel.settings.open();
				}}
			>
				<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
					<circle cx="10" cy="10" r="2.5" />
					<path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" />
				</svg>
			</button>
			<button aria-label={zh.right} onClick={right}>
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
