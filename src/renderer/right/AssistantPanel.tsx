import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssistantEvent, AssistantState } from '../../shared/assistant';
import { assistantSettingsKey } from '../../shared/defaults';
import { useWorkspace } from '../workspace';
import { zh } from '../../shared/strings';
import { errorMessage } from '../../shared/errors';
import { assistantContext } from '../assistant/context';
import { useEditorContext } from '../assistant/useEditorContext';
import { TranscriptItem } from '../assistant/TranscriptItem';
import { applyAssistantEvent } from '../assistant/state';

export function AssistantPanel({
	visible = true,
	focusRequest = 0,
	stopRequest = 0,
}: {
	visible?: boolean;
	focusRequest?: number;
	stopRequest?: number;
}) {
	const workspace = useWorkspace();
	const [state, setState] = useState<AssistantState>({ items: [], busy: false, status: '', options: [] });
	const [hydrated, setHydrated] = useState(false);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [draft, setDraft] = useState('');
	const [error, setError] = useState('');
	const [saving, setSaving] = useState(false);
	const [resetting, setResetting] = useState(false);
	const panel = useRef<HTMLElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const popover = useRef<HTMLDivElement>(null);
	const log = useRef<HTMLDivElement>(null);
	const composing = useRef(false);
	const sendGeneration = useRef(0);
	const stoppedBeforeSend = useRef(false);
	const atBottom = useRef(true);
	const busy = state.busy || saving || resetting || workspace.reverting;
	const { context, refresh: refreshContext } = useEditorContext(workspace);
	const failRef = useRef(workspace.fail);
	failRef.current = workspace.fail;
	const settingsRef = useRef(workspace.settings);
	settingsRef.current = workspace.settings;
	const showError = useCallback((message: string) => {
		if (panel.current && !panel.current.offsetParent) {
			failRef.current(message);
		} else {
			setError(message);
		}
	}, []);
	const run = useCallback(
		(operation: Promise<unknown>) => {
			void operation.catch((error) => showError(errorMessage(error)));
		},
		[showError],
	);
	const closePicker = useCallback(() => {
		setPickerOpen(false);
		setTimeout(() => input.current?.focus(), 0);
	}, []);

	const stop = () => {
		stoppedBeforeSend.current = true;
		run(window.novel.assistant.stop());
	};
	const stopRef = useRef(stop);
	stopRef.current = stop;
	const newSession = () => {
		sendGeneration.current++;
		setResetting(true);
		setDraft('');
		setError('');
		run(window.novel.assistant.newSession().finally(() => setResetting(false)));
	};

	useEffect(() => {
		let alive = true;
		let ready = false;
		const pending: AssistantEvent[] = [];
		const unsubscribe = window.novel.assistant.onChanged((event) => {
			if (ready) {
				setState((state) => applyAssistantEvent(state, event));
			} else {
				pending.push(event);
			}
		});
		void window.novel.assistant
			.state()
			.then((next) => {
				if (alive) {
					setState(pending.reduce(applyAssistantEvent, next));
					ready = true;
					setHydrated(true);
				}
			})
			.catch((error) => {
				if (alive) {
					setError(errorMessage(error));
				}
			});
		return () => {
			alive = false;
			unsubscribe();
		};
	}, []);
	useEffect(() => {
		if (focusRequest > 0) {
			requestAnimationFrame(() => input.current?.focus());
		}
	}, [focusRequest]);
	useEffect(() => {
		if (stopRequest > 0) {
			stopRef.current();
		}
	}, [stopRequest]);
	useEffect(() => {
		if (hydrated && visible && !state.options.length && !state.probing && !busy) {
			run(window.novel.assistant.probe());
		}
	}, [hydrated, visible, state.options.length, state.probing, busy, run]);
	const lastAssistantKey = useRef(assistantSettingsKey(workspace.settings));
	useEffect(() => {
		if (!hydrated || !visible) {
			return;
		}
		const currentKey = assistantSettingsKey(settingsRef.current);
		if (currentKey !== lastAssistantKey.current) {
			lastAssistantKey.current = currentKey;
			run(window.novel.assistant.probe());
		}
		return window.novel.settings.onChanged((next) => {
			const nextKey = assistantSettingsKey(next);
			if (nextKey !== lastAssistantKey.current) {
				lastAssistantKey.current = nextKey;
				run(window.novel.assistant.probe());
			}
		});
	}, [hydrated, visible, run]);
	useEffect(() => {
		if (!pickerOpen) {
			return;
		}
		if (busy || !state.options.length || !visible) {
			setPickerOpen(false);
			return;
		}
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				closePicker();
			}
		};
		const onMouseDown = (event: MouseEvent) => {
			const target = event.target as Node | null;
			if (target && !popover.current?.contains(target) && !trigger.current?.contains(target)) {
				closePicker();
			}
		};
		window.addEventListener('keydown', onKeyDown, true);
		window.addEventListener('mousedown', onMouseDown, true);
		return () => {
			window.removeEventListener('keydown', onKeyDown, true);
			window.removeEventListener('mousedown', onMouseDown, true);
		};
	}, [pickerOpen, busy, state.options.length, visible, closePicker]);
	useEffect(() => {
		if (atBottom.current && log.current) {
			log.current.scrollTop = log.current.scrollHeight;
		}
	}, [state]);

	const send = async () => {
		if (busy || !draft.trim() || composing.current) {
			return;
		}
		const generation = ++sendGeneration.current;
		stoppedBeforeSend.current = false;
		const text = draft;
		setSaving(true);
		setError('');
		try {
			if (!(await workspace.saveAll())) {
				setError(zh.assistantSaveFailed);
				return;
			}
			if (generation !== sendGeneration.current || stoppedBeforeSend.current) {
				return;
			}
			setDraft((current) => (current === text ? '' : current));
			atBottom.current = true;
			refreshContext();
			const sent = await window.novel.assistant.send(text, assistantContext(workspace.current()));
			if (!sent && generation === sendGeneration.current) {
				setDraft((current) => current || text);
			}
		} catch (error) {
			if (generation === sendGeneration.current) {
				setDraft((current) => current || text);
				setError(errorMessage(error));
			}
		} finally {
			setSaving(false);
		}
	};
	const askRevert = useCallback(
		(record: number, mode: 'turn' | 'undo') => {
			workspace.askRevert(record, mode);
		},
		[workspace.askRevert],
	);
	const showDiff = useCallback(
		(record: number, path: string) => {
			workspace.openSnapshotDiff(record, path);
		},
		[workspace.openSnapshotDiff],
	);
	const answer = useCallback((id: string, allow: boolean) => run(window.novel.assistant.answer(id, allow)), [run]);
	const modelOption = state.options.find((option) => option.category === 'model');
	const effortOption = state.options.find((option) => option.category === 'thought_level');
	const optionLabel = [modelOption, effortOption]
		.flatMap((option) => (option ? [option.values.find((entry) => entry.value === option.value)?.name ?? option.value] : []))
		.join(' ');
	return (
		<section className="assistant-panel" aria-label={zh.assistant} ref={panel}>
			<header className="assistant-heading">
				<strong>{zh.assistant}</strong>
				<button disabled={resetting || (saving && !state.busy)} onClick={newSession}>
					{zh.assistantNewSession}
				</button>
			</header>
			<div
				className="assistant-log"
				ref={log}
				role="log"
				aria-label={zh.assistantConversation}
				onScroll={() => {
					const element = log.current!;
					atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
				}}
			>
				{state.items.map((item, i) => (
					<TranscriptItem key={i} item={item} busy={busy} diff={showDiff} revert={askRevert} answer={answer} />
				))}
			</div>
			{error ? (
				<div className="assistant-notice error" role="alert">
					{error}
					<button aria-label={zh.dismiss} onClick={() => setError('')}>
						×
					</button>
				</div>
			) : null}
			{state.status ? (
				<div className="assistant-status" role="status">
					{state.status}
				</div>
			) : null}
			<div className="assistant-composer">
				{pickerOpen && state.options.length > 0 && !busy ? (
					<div className="assistant-option-popover" ref={popover} role="dialog" aria-label={zh.model}>
						{modelOption ? (
							<div className="assistant-model-list">
								{modelOption.values.map((entry) => {
									const selected = entry.value === modelOption.value;
									return (
										<button
											type="button"
											key={entry.value}
											className="assistant-model-item"
											aria-pressed={selected}
											onClick={() => {
												run(window.novel.assistant.setOption(modelOption.id, entry.value));
												closePicker();
											}}
										>
											<span className="assistant-model-text">
												<span>{entry.name}</span>
												{entry.description ? <small>{entry.description}</small> : null}
											</span>
											{selected ? (
												<span className="assistant-model-check" aria-hidden="true">
													✓
												</span>
											) : null}
										</button>
									);
								})}
							</div>
						) : null}
						{effortOption ? (
							<div className="assistant-effort-row">
								<span className="assistant-effort-label">{zh.assistantEffort}</span>
								<div className="assistant-effort-segments" role="group" aria-label={zh.assistantEffort}>
									{effortOption.values.map((entry) => (
										<button
											type="button"
											key={entry.value}
											aria-pressed={entry.value === effortOption.value}
											onClick={() => {
												run(window.novel.assistant.setOption(effortOption.id, entry.value));
											}}
										>
											{entry.name}
										</button>
									))}
								</div>
							</div>
						) : null}
					</div>
				) : null}
				{context ? (
					<div className="assistant-context" title={context.path}>
						{zh.assistantContext}：{context.path.split('/').at(-1)} · {zh.assistantLine(context.line)}
						{context.selection
							? ` · ${zh.assistantSelected([...context.selection.text].length)} ${context.selection.text.slice(0, 24)}`
							: ''}
					</div>
				) : null}
				<textarea
					ref={input}
					onFocus={refreshContext}
					rows={3}
					aria-label={zh.assistantInput}
					placeholder={zh.assistantPlaceholder}
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
					onCompositionStart={() => {
						composing.current = true;
					}}
					onCompositionEnd={() => {
						composing.current = false;
					}}
					onKeyDown={(event) => {
						if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
							event.preventDefault();
							void send();
						}
					}}
				/>
				<div className="assistant-actions">
					{state.options.length > 0 ? (
						<button
							type="button"
							ref={trigger}
							className="assistant-option-trigger"
							aria-haspopup="dialog"
							aria-expanded={pickerOpen}
							disabled={busy}
							onClick={() => (pickerOpen ? closePicker() : setPickerOpen(true))}
						>
							{optionLabel}
						</button>
					) : state.probing ? (
						<button type="button" className="assistant-option-trigger placeholder" disabled />
					) : null}
					{busy ? (
						<button disabled={resetting} onClick={stop}>
							{zh.assistantStop}
						</button>
					) : (
						<button
							disabled={busy || !draft.trim()}
							onClick={() => {
								void send();
							}}
						>
							{zh.assistantSend}
						</button>
					)}
				</div>
			</div>
		</section>
	);
}
