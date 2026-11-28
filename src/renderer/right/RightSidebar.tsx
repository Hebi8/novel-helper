import { OutlinePanel } from './OutlinePanel';
import { LorePanel } from './LorePanel';
import { AssistantPanel } from './AssistantPanel';
import { zh } from '../../shared/strings';
export function RightSidebar({
	section,
	select,
	hidden,
	assistantMounted,
	assistantFocusRequest,
	assistantStopRequest,
}: {
	section: number;
	select(i: number): void;
	hidden: boolean;
	assistantMounted: boolean;
	assistantFocusRequest: number;
	assistantStopRequest: number;
}) {
	return (
		<aside className="sidebar right" style={{ display: hidden ? 'none' : undefined }}>
			<nav className="segments" aria-label={zh.right}>
				{[zh.readOutline, zh.readLore, zh.assistant].map((label, i) => (
					<button key={label} aria-pressed={section === i} onClick={() => select(i)}>
						{label}
					</button>
				))}
			</nav>
			<div className="sidebar-panel" hidden={section !== 0}>
				<OutlinePanel />
			</div>
			<div className="sidebar-panel" hidden={section !== 1}>
				<LorePanel />
			</div>
			<div className="sidebar-panel" hidden={section !== 2}>
				{assistantMounted ? (
					<AssistantPanel visible={!hidden && section === 2} focusRequest={assistantFocusRequest} stopRequest={assistantStopRequest} />
				) : null}
			</div>
		</aside>
	);
}
