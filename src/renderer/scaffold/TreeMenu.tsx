import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { zh } from '../../shared/strings';
export interface TreeMenuAction {
	label: string;
	run(): void;
	danger?: boolean;
	separatorBefore?: boolean;
}
export function TreeMenu({
	x,
	y,
	label = zh.chapters,
	close,
	actions,
}: {
	x: number;
	y: number;
	label?: string;
	close(): void;
	actions: TreeMenuAction[];
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
		left: typeof window === 'undefined' ? x : Math.max(8, Math.min(x, Math.max(8, window.innerWidth - 180))),
		top: typeof window === 'undefined' ? y : Math.max(8, y),
	}));
	const actionKey = actions.map((action) => action.label).join('\0');

	useLayoutEffect(() => {
		const el = menuRef.current;
		if (!el || typeof window === 'undefined') {
			return;
		}
		const left = Math.max(8, Math.min(x, Math.max(8, window.innerWidth - el.offsetWidth - 8)));
		const top = Math.max(8, Math.min(y, Math.max(8, window.innerHeight - el.offsetHeight - 8)));
		setPos((current) => (current.left === left && current.top === top ? current : { left, top }));
	}, [x, y, actions.length, actionKey]);

	return (
		<div
			className="menu-backdrop"
			onMouseDown={close}
			onKeyDown={(event) => {
				if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
					close();
				}
			}}
		>
			<div
				ref={menuRef}
				className="context-menu"
				role="menu"
				aria-label={label}
				style={{ left: pos.left, top: pos.top }}
				onMouseDown={(event) => event.stopPropagation()}
			>
				{actions.map((action, i) => (
					<Fragment key={action.label}>
						{action.separatorBefore ? <hr /> : null}
						<button
							role="menuitem"
							className={action.danger ? 'danger' : undefined}
							autoFocus={i === 0}
							onClick={() => {
								close();
								action.run();
							}}
						>
							{action.label}
						</button>
					</Fragment>
				))}
			</div>
		</div>
	);
}
