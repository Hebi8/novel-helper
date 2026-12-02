import { writingPreferences } from './preferences';
import { ConflictBar } from './ConflictBar';
import { LoreForm } from './LoreForm';
import { useDocument } from './useDocument';
import { loreExtension, updateLore } from '../reference/loreExtension';
import { useWorkspace } from '../workspace';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Annotation, ChangeSet, EditorSelection, EditorState, StateEffect, StateField, type Text, Transaction } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory, redo, undo } from '@codemirror/commands';
import { search, searchKeymap, openSearchPanel } from '@codemirror/search';
import { markdown } from '@codemirror/lang-markdown';
import { GhostController } from '../ghost/extension';
import { commitLoreField, diffFrontmatterPrefix, inspectLoreForm } from '../../core/loreForm';
import { groupLore } from '../../core/loreGroups';
import { frontmatterLength, stem } from '../../core/text';
import type { Settings, TabState } from '../../shared/api';
import { completionSettingsKey } from '../../shared/defaults';
import { LINE_HEIGHT_VALUES } from '../../shared/settings';
import type { DocumentModel } from './document';
import { createProse, wordCountsAt, type EditorWordCounts } from './prose';
import { zh } from '../../shared/strings';

const formEdit = Annotation.define<boolean>();
const revealHidden = Annotation.define<boolean>();
const setHideFrontmatter = StateEffect.define<boolean>();
const hideFrontmatter = StateField.define<boolean>({
	create: () => false,
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setHideFrontmatter)) {
				value = effect.value;
			}
		}
		return value;
	},
});

function hiddenFrontmatterEnd(state: EditorState): number {
	if (!state.field(hideFrontmatter)) {
		return 0;
	}
	const text = state.doc.toString();
	const head = frontmatterLength(text);
	if (head > 0) {
		return text[head - 1] === '\n' ? head : 0;
	}
	return text.startsWith('\uFEFF') ? 1 : 0;
}

function buildFrontmatterDecorations(state: EditorState): DecorationSet {
	const end = hiddenFrontmatterEnd(state);
	if (end === 0) {
		return Decoration.none;
	}
	if (end === 1 && state.doc.sliceString(0, 1) === '\uFEFF') {
		return Decoration.set([Decoration.replace({}).range(0, 1)]);
	}
	return Decoration.set([Decoration.replace({ block: true }).range(0, end - 1)]);
}

const frontmatterDecoration = StateField.define<DecorationSet>({
	create: buildFrontmatterDecorations,
	update(value, tr) {
		if (tr.docChanged || tr.startState.field(hideFrontmatter) !== tr.state.field(hideFrontmatter)) {
			return buildFrontmatterDecorations(tr.state);
		}
		return value;
	},
	provide: (field) => EditorView.decorations.from(field),
});

function clampSelection(selection: EditorSelection, minPos: number): EditorSelection {
	return EditorSelection.create(
		selection.ranges.map((range) => EditorSelection.range(Math.max(minPos, range.anchor), Math.max(minPos, range.head))),
		selection.mainIndex,
	);
}

const frontmatterGuard = EditorState.transactionFilter.of((tr) => {
	const startGuard = hiddenFrontmatterEnd(tr.startState);
	let touchesHidden = false;
	if (startGuard > 0) {
		tr.changes.iterChanges((fromA) => {
			if (fromA < startGuard) {
				touchesHidden = true;
			}
		});
	}
	if (!touchesHidden) {
		const endGuard = hiddenFrontmatterEnd(tr.state);
		const sel = tr.newSelection;
		if (endGuard > 0 && sel.ranges.some((range) => range.anchor < endGuard || range.head < endGuard)) {
			if (tr.isUserEvent('select.search') || tr.annotation(revealHidden)) {
				return [tr, { effects: setHideFrontmatter.of(false) }];
			}
			return [tr, { selection: clampSelection(sel, endGuard) }];
		}
		return tr;
	}
	const specs: { from: number; to: number; insert: Text }[] = [];
	tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
		if (fromA >= startGuard) {
			specs.push({ from: fromA, to: toA, insert: inserted });
		} else if (toA > startGuard) {
			specs.push({ from: startGuard, to: toA, insert: inserted });
		}
	});
	const changes = ChangeSet.of(specs, tr.startState.doc.length);
	const selection = tr.selection
		? EditorSelection.create(
				tr.selection.ranges.map((range) => {
					const anchor0 = Math.max(startGuard, tr.changes.invertedDesc.mapPos(range.anchor, 1));
					const head0 = Math.max(startGuard, tr.changes.invertedDesc.mapPos(range.head, 1));
					return EditorSelection.range(Math.max(startGuard, changes.mapPos(anchor0, 1)), Math.max(startGuard, changes.mapPos(head0, 1)));
				}),
				tr.selection.mainIndex,
			)
		: EditorSelection.create(
				tr.startState.selection.ranges.map((range) =>
					EditorSelection.range(Math.max(startGuard, changes.mapPos(range.anchor, 1)), Math.max(startGuard, changes.mapPos(range.head, 1))),
				),
				tr.startState.selection.mainIndex,
			);
	const userEvent = tr.annotation(Transaction.userEvent);
	return {
		changes,
		selection,
		effects: StateEffect.mapEffects(StateEffect.mapEffects(tr.effects, tr.changes.invertedDesc), changes),
		annotations: userEvent ? Transaction.userEvent.of(userEvent) : undefined,
		scrollIntoView: tr.scrollIntoView,
	};
});

export interface EditorHandle {
	view: EditorView;
	ghost: GhostController;
	reload(): void;
	find(): void;
	goTo(offset: number): void;
}
interface Props {
	document: DocumentModel;
	tab: TabState;
	active: boolean;
	visible?: boolean;
	side?: 'left' | 'right';
	focused?(): void;
	chapter: boolean;
	settings: Settings;
	limited: boolean;
	nextRequestId(): number;
	ready(handle?: EditorHandle): void;
	cursor(anchor: number, head: number, focused?: boolean, counts?: EditorWordCounts): void;
	close(): void;
}
export function Editor({
	document: model,
	tab,
	active,
	chapter,
	settings,
	limited,
	ready,
	cursor,
	close,
	nextRequestId,
	visible = active,
	focused,
	side,
}: Props) {
	useDocument(model);
	const workspace = useWorkspace();
	const lore = !model.readOnly && workspace.reference.entries.some((entry) => entry.id === model.path);
	const [sourceMode, setSourceMode] = useState(false);
	const [syncVersion, setSyncVersion] = useState(0);
	const [ghostText, setGhostText] = useState('');
	const formData = lore ? inspectLoreForm(model.text) : undefined;
	const formActive = lore && !sourceMode && formData !== undefined;
	const baseTypes = lore
		? groupLore(workspace.reference.entries)
				.map((group) => group.type)
				.filter(Boolean)
		: [];
	const types = formData?.type && !baseTypes.includes(formData.type) ? [...baseTypes, formData.type] : baseTypes;
	const settingsRef = useRef(settings);
	settingsRef.current = settings;
	const callbacksOpen = useRef(workspace.open);
	const entriesRef = useRef(workspace.reference.entries);
	entriesRef.current = workspace.reference.entries;
	callbacksOpen.current = workspace.open;
	const loreRef = useRef(lore);
	loreRef.current = lore;
	const sourceModeRef = useRef(sourceMode);
	sourceModeRef.current = sourceMode;
	const formDataRef = useRef(formData);
	formDataRef.current = formData;
	const parent = useRef<HTMLDivElement>(null);
	const handle = useRef<EditorHandle | undefined>(undefined);
	const callbacks = useRef({ ready, cursor });
	callbacks.current = { ready, cursor };
	useEffect(() => {
		const ghost = new GhostController(
			model.path,
			chapter,
			window.novel,
			settings.debounceMs,
			nextRequestId,
			{
				start: () => model.compositionStart(),
				end: (text) => model.compositionEnd(text),
			},
			setGhostText,
		);
		const isEditorFocused = (target: EditorView) => target.root.activeElement === target.contentDOM;
		const emitCursor = (target: EditorView, isFocused = isEditorFocused(target), counts = wordCountsAt(target.state)) => {
			const sel = target.state.selection.main;
			callbacks.current.cursor(sel.anchor, sel.head, isFocused, counts);
		};
		const extensions = [
			history(),
			EditorState.readOnly.of(model.readOnly),
			EditorView.editable.of(!model.readOnly),
			...(chapter && !model.readOnly ? [drawSelection({ cursorBlinkRate: 1200 })] : []),
			EditorView.domEventObservers({
				focus: (_event, target) => {
					emitCursor(target, true);
				},
				blur: (_event, target) => {
					target.dom.classList.remove('cm-composing');
					emitCursor(target, false);
				},
				compositionstart: (_event, target) => {
					target.dom.classList.add('cm-composing');
				},
				compositionend: (_event, target) => {
					target.dom.classList.remove('cm-composing');
				},
			}),

			ghost.extension(),
			createProse({ chapter, autoPair: () => settingsRef.current['editor.autoPair'] }),
			writingPreferences(() => settingsRef.current['editor.centerLine']),
			markdown(),
			EditorView.lineWrapping,
			EditorState.phrases.of(zh.search),
			search({ top: true }),
			keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
			EditorView.contentAttributes.of({ 'aria-label': model.path, spellcheck: 'false' }),
			EditorView.updateListener.of((update) => {
				if (update.startState.field(hideFrontmatter) && !update.state.field(hideFrontmatter) && loreRef.current && !sourceModeRef.current) {
					sourceModeRef.current = true;
					setSourceMode(true);
				}
				let counts: EditorWordCounts | undefined;
				if (update.docChanged) {
					const fromForm = update.transactions.some((tr) => tr.annotation(formEdit));
					if (!fromForm) {
						setSyncVersion((n) => n + 1);
						if (
							!update.state.field(hideFrontmatter) &&
							loreRef.current &&
							!sourceModeRef.current &&
							update.transactions.some((tr) => tr.isUserEvent('input'))
						) {
							sourceModeRef.current = true;
							setSourceMode(true);
						}
					}
					counts = wordCountsAt(update.state);
					model.edit(update.state.doc.toString(), counts.total);
				}
				const endGuard = hiddenFrontmatterEnd(update.state);
				if (endGuard > 0 && update.state.selection.ranges.some((range) => range.anchor < endGuard || range.head < endGuard)) {
					queueMicrotask(() => {
						const currentView = handle.current?.view;
						if (!currentView) {
							return;
						}
						const guardNow = hiddenFrontmatterEnd(currentView.state);
						if (guardNow > 0 && currentView.state.selection.ranges.some((range) => range.anchor < guardNow || range.head < guardNow)) {
							currentView.dispatch({
								selection: clampSelection(currentView.state.selection, guardNow),
								annotations: Transaction.addToHistory.of(false),
							});
						}
					});
				}
				if (update.selectionSet || update.docChanged || update.focusChanged) {
					emitCursor(update.view, isEditorFocused(update.view), counts);
				}
			}),
		];
		const stateFor = (anchor: number, head: number, hide: boolean) => {
			const minPos = hide ? (formDataRef.current?.prefix.length ?? 0) : 0;
			const clamp = (pos: number) => Math.max(minPos, Math.min(pos, model.text.length));
			return EditorState.create({
				doc: model.text,
				selection: { anchor: clamp(anchor), head: clamp(head) },
				extensions: [
					hideFrontmatter.init(() => hide),
					frontmatterDecoration,
					frontmatterGuard,
					model.readOnly ? [] : loreExtension(entriesRef.current, (path, options) => callbacksOpen.current(path, options)),
					...extensions,
				],
			});
		};
		const initialHide = loreRef.current && !sourceModeRef.current && formDataRef.current !== undefined;
		const view = new EditorView({ parent: parent.current!, state: stateFor(tab.anchor, tab.head, initialHide) });
		ghost.attach(view);
		emitCursor(view);
		const instance: EditorHandle = {
			view,
			ghost,
			find: () => {
				openSearchPanel(view);
			},
			goTo: (offset) => {
				const target = Math.max(0, Math.min(offset, view.state.doc.length));
				if (loreRef.current && formDataRef.current && target < formDataRef.current.prefix.length) {
					sourceModeRef.current = true;
					setSourceMode(true);
				}
				view.dispatch({ selection: { anchor: target }, scrollIntoView: true, annotations: revealHidden.of(true) });
			},
			reload: () => {},
		};
		// Reload changes are excluded from history; a fresh history starts with the disk version.
		instance.reload = () => {
			ghost.send({ type: 'blur' });
			const selection = view.state.selection.main;
			const nextForm = loreRef.current ? inspectLoreForm(model.text) : undefined;
			formDataRef.current = nextForm;
			const nextHide = loreRef.current && !sourceModeRef.current && nextForm !== undefined;
			view.setState(stateFor(selection.anchor, selection.head, nextHide));
			setSyncVersion((n) => n + 1);
			ghost.attach(view);
			emitCursor(view);
			if (view.hasFocus) {
				ghost.send({ type: 'focus' });
			}
		};
		handle.current = instance;
		callbacks.current.ready(instance);
		return () => {
			callbacks.current.ready(undefined);
			ghost.dispose();
			setGhostText('');
			view.destroy();
		};
	}, [model]);
	useEffect(() => {
		const view = handle.current?.view;
		const nextHide = loreRef.current && !sourceModeRef.current && formDataRef.current !== undefined;
		if (!view) {
			return;
		}
		if (view.state.field(hideFrontmatter) !== nextHide) {
			view.dispatch({
				effects: setHideFrontmatter.of(nextHide),
				annotations: Transaction.addToHistory.of(false),
			});
		}
		view.requestMeasure();
	}, [formActive]);
	const completionKey = completionSettingsKey(settings);
	useEffect(() => {
		handle.current?.ghost.settings(
			settings.enabled && !model.readOnly,
			settings.trigger === 'auto',
			limited,
			settings.debounceMs,
			completionKey,
		);
	}, [settings.enabled, settings.trigger, settings.debounceMs, model.readOnly, limited, completionKey]);
	useEffect(() => {
		handle.current?.view.requestMeasure();
	}, [settings]);
	useEffect(() => {
		if (active) {
			handle.current?.view.requestMeasure();
			if (!parent.current?.parentElement?.contains(window.document.activeElement)) {
				handle.current?.view.focus();
			}
			if (handle.current) {
				const v = handle.current.view;
				const sel = v.state.selection.main;
				callbacks.current.cursor(sel.anchor, sel.head, v.root.activeElement === v.contentDOM, wordCountsAt(v.state));
				v.dispatch({ effects: EditorView.scrollIntoView(sel.head) });
			}
		} else {
			handle.current?.ghost.send({ type: 'blur' });
			void model.save();
		}
	}, [active, model]);
	useEffect(() => {
		if (!model.readOnly) {
			handle.current?.view.dispatch({ effects: updateLore.of(workspace.reference.entries) });
		}
	}, [workspace.reference.entries, model]);
	useEffect(() => {
		if (visible) {
			handle.current?.view.requestMeasure();
		}
	}, [visible]);
	const commit = (key: string, raw: string | boolean | readonly string[], discrete = false) => {
		const view = handle.current?.view;
		if (!view) {
			return;
		}
		const docText = view.state.doc.toString();
		const current = inspectLoreForm(docText);
		if (!current) {
			return;
		}
		const nextText = commitLoreField(docText, current, key, raw);
		if (nextText === undefined) {
			return;
		}
		const nextForm = inspectLoreForm(nextText);
		if (!nextForm) {
			return;
		}
		const diff = diffFrontmatterPrefix(current.prefix, nextForm.prefix);
		const changeSet = ChangeSet.of([diff], view.state.doc.length);
		const minPos = nextForm.prefix.length;
		const selection = EditorSelection.create(
			view.state.selection.ranges.map((range) =>
				EditorSelection.range(Math.max(minPos, changeSet.mapPos(range.anchor, 1)), Math.max(minPos, changeSet.mapPos(range.head, 1))),
			),
			view.state.selection.mainIndex,
		);
		formDataRef.current = nextForm;
		view.dispatch({
			changes: changeSet,
			selection,
			filter: false,
			userEvent: discrete ? 'input' : 'input.type',
			annotations: discrete ? [formEdit.of(true), isolateHistory.of('full')] : formEdit.of(true),
		});
	};
	const title = lore ? stem(model.path) : '';
	const editorClasses = [
		'editor',
		chapter ? 'is-chapter' : '',
		chapter ? `spacing-${settings['editor.paragraphSpacing']}` : '',
		chapter && settings['editor.firstLineIndent'] ? 'indent-enabled' : '',
		chapter && settings['editor.headingCenter'] ? 'heading-center' : '',
		chapter && settings['editor.focusParagraph'] ? 'focus-paragraph' : '',
		settings['editor.centerLine'] ? 'center-line' : '',
	]
		.filter(Boolean)
		.join(' ');
	const showTouchGhostBar = Boolean(
		active &&
		ghostText &&
		typeof window !== 'undefined' &&
		(window.novelPlatform === 'ios' || window.matchMedia?.('(pointer: coarse)').matches),
	);
	return (
		<div
			className={`editor-pane pane-${side}${lore ? ' is-lore' : ''}${chapter ? ' is-chapter-pane' : ''}`}
			onFocus={focused}
			style={
				{
					display: visible ? undefined : 'none',
					'--writing-font': settings['editor.fontFamily'],
					'--writing-size': `${settings['editor.fontSize']}px`,
					...(chapter && {
						'--writing-lh': String(LINE_HEIGHT_VALUES[settings['editor.lineHeight']] ?? 1.95),
						'--heading-size': `${settings['editor.headingFontSize']}px`,
						'--line-chars': String(settings['editor.lineWidth']),
					}),
				} as CSSProperties
			}
		>
			<ConflictBar document={model} reload={() => handle.current?.reload()} close={close} />
			{formActive && formData ? (
				<LoreForm
					title={title}
					data={formData}
					types={types}
					syncVersion={syncVersion}
					commit={commit}
					compositionStart={() => model.compositionStart()}
					compositionEnd={() => {
						const view = handle.current?.view;
						model.compositionEnd(view ? view.state.doc.toString() : model.text);
					}}
					undo={() => {
						if (handle.current) {
							undo(handle.current.view);
						}
					}}
					redo={() => {
						if (handle.current) {
							redo(handle.current.view);
						}
					}}
					showSource={() => {
						sourceModeRef.current = true;
						setSourceMode(true);
						queueMicrotask(() => handle.current?.view.focus());
					}}
				/>
			) : lore ? (
				<div className="lore-source-head">
					<div className="lore-title-row">
						<h2>{title}</h2>
						{formData ? (
							<button
								type="button"
								className="lore-mode-toggle"
								onClick={() => {
									sourceModeRef.current = false;
									setSourceMode(false);
									queueMicrotask(() => handle.current?.view.focus());
								}}
							>
								{zh.loreForm}
							</button>
						) : null}
					</div>
					<hr className="lore-rule" />
				</div>
			) : null}
			<div className={editorClasses} ref={parent} />
			{showTouchGhostBar ? (
				<div className="ghost-touch-bar" role="toolbar" aria-label={zh.continuation}>
					<button
						type="button"
						className="primary"
						onPointerDown={(event) => event.preventDefault()}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => handle.current?.ghost.send({ type: 'tab' })}
					>
						{zh.ghostAccept}
					</button>
					<button
						type="button"
						onPointerDown={(event) => event.preventDefault()}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => handle.current?.ghost.send({ type: 'sentence' })}
					>
						{zh.ghostAcceptSentence}
					</button>
					<button
						type="button"
						onPointerDown={(event) => event.preventDefault()}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => handle.current?.ghost.send({ type: 'escape' })}
					>
						{zh.ghostDismiss}
					</button>
				</div>
			) : null}
		</div>
	);
}
