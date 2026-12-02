import { useEffect, useId, useRef, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import { zh } from '../../shared/strings';
import { App } from '../App';
import { SettingsWindow } from '../settings/SettingsWindow';
import { TabBar } from './TabBar';

function useVisualViewportHeight(): void {
	useEffect(() => {
		const root = document.documentElement;
		const update = () => {
			const vv = window.visualViewport;
			const height = vv ? Math.round(vv.height) : window.innerHeight;
			const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
			root.style.setProperty('--app-height', `${height}px`);
			root.style.setProperty('--viewport-offset-top', `${offsetTop}px`);
		};
		update();
		const vv = window.visualViewport;
		vv?.addEventListener('resize', update);
		vv?.addEventListener('scroll', update);
		window.addEventListener('resize', update);
		return () => {
			vv?.removeEventListener('resize', update);
			vv?.removeEventListener('scroll', update);
			window.removeEventListener('resize', update);
			root.style.removeProperty('--app-height');
			root.style.removeProperty('--viewport-offset-top');
		};
	}, []);
}

function NewBookSheet({ close }: { close(): void }) {
	const [name, setName] = useState('');
	const [icloudAvailable, setICloudAvailable] = useState(false);
	const [location, setLocation] = useState<'local' | 'icloud'>('local');
	const [error, setError] = useState('');
	const [pending, setPending] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const nameId = useId();

	useEffect(() => {
		let alive = true;
		inputRef.current?.focus();
		void window.novelMobile?.environment().then((env) => {
			if (alive) {
				setICloudAvailable(env.icloudAvailable);
				setLocation(env.icloudAvailable ? 'icloud' : 'local');
			}
		});
		return () => {
			alive = false;
		};
	}, []);

	const submit = async () => {
		const trimmed = name.trim();
		if (!trimmed || pending || !window.novelMobile) {
			return;
		}
		setPending(true);
		setError('');
		try {
			const result = await window.novelMobile.createBook({ name: trimmed, location });
			if (result.kind === 'error') {
				setError(errorMessage(result.message));
				return;
			}
			close();
		} catch (err) {
			const code = (err as { code?: string } | undefined)?.code;
			setError(code === 'EEXIST' ? zh.bookAlreadyExists : errorMessage(err));
		} finally {
			setPending(false);
		}
	};

	const pickExisting = async () => {
		if (pending || !window.novelMobile) {
			return;
		}
		setPending(true);
		setError('');
		try {
			const result = await window.novelMobile.pickExistingFolder();
			if (result.kind === 'error') {
				setError(errorMessage(result.message));
				return;
			}
			if (result.kind !== 'cancelled') {
				close();
			}
		} catch (err) {
			const code = (err as { code?: string } | undefined)?.code;
			setError(code === 'EEXIST' ? zh.bookAlreadyExists : errorMessage(err));
		} finally {
			setPending(false);
		}
	};

	return (
		<div className="popover-backdrop" onMouseDown={() => !pending && close()}>
			<form
				className="input-popover new-book-sheet"
				role="dialog"
				aria-modal="true"
				aria-label={zh.createBookTitle}
				onMouseDown={(event) => event.stopPropagation()}
				onKeyDown={(event) => {
					if (event.key === 'Escape' && !event.nativeEvent.isComposing && !pending) {
						event.preventDefault();
						close();
					}
				}}
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<h3>{zh.createBookTitle}</h3>
				<label htmlFor={nameId}>
					{zh.bookFolderName}
					<input
						ref={inputRef}
						id={nameId}
						type="text"
						value={name}
						disabled={pending}
						autoComplete="off"
						onChange={(event) => setName(event.target.value)}
					/>
				</label>
				<div className="new-book-location">
					<span className="lore-dialog-label">{zh.bookLocation}</span>
					<div className="settings-segs" role="radiogroup" aria-label={zh.bookLocation}>
						{icloudAvailable ? (
							<button
								type="button"
								role="radio"
								aria-checked={location === 'icloud'}
								className={location === 'icloud' ? 'on' : ''}
								disabled={pending}
								onClick={() => setLocation('icloud')}
							>
								{zh.saveInICloud}
							</button>
						) : null}
						<button
							type="button"
							role="radio"
							aria-checked={location === 'local'}
							className={location === 'local' ? 'on' : ''}
							disabled={pending}
							onClick={() => setLocation('local')}
						>
							{zh.saveOnDevice}
						</button>
					</div>
				</div>
				{error ? <p role="alert">{error}</p> : null}
				<div className="panel-actions new-book-actions">
					<button type="button" disabled={pending} onClick={() => void pickExisting()}>
						{zh.chooseExistingFolder}
					</button>
					<span className="grow" />
					<button type="button" disabled={pending} onClick={close}>
						{zh.cancel}
					</button>
					<button type="submit" className="primary" disabled={pending || !name.trim()}>
						{zh.createBookAction}
					</button>
				</div>
			</form>
		</div>
	);
}

export function MobileShell() {
	useVisualViewportHeight();
	const [renderKey, setRenderKey] = useState(() => window.novelMobile?.activeRenderKey() ?? 1);
	const [focus, setFocus] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [newBookOpen, setNewBookOpen] = useState(false);

	useEffect(() => {
		const mobile = window.novelMobile;
		if (!mobile) {
			return;
		}
		const offs = [
			mobile.onActiveTabChanged((key) => {
				setRenderKey(key);
			}),
			mobile.onSettingsOpenRequested(() => {
				setSettingsOpen(true);
			}),
			mobile.onNewBookSheetRequested(() => {
				setNewBookOpen(true);
			}),
			mobile.onFocusChanged(setFocus),
		];
		return () => {
			offs.forEach((off) => off());
		};
	}, []);

	return (
		<div className={`mobile-shell ${focus ? 'focus-mode' : ''}`}>
			{!focus ? <TabBar /> : null}
			<div className="mobile-shell-body">
				<App key={renderKey} />
			</div>
			{settingsOpen ? (
				<div className="mobile-settings-modal" role="dialog" aria-modal="true" aria-label={zh.settings}>
					<SettingsWindow onClose={() => setSettingsOpen(false)} />
				</div>
			) : null}
			{newBookOpen ? <NewBookSheet close={() => setNewBookOpen(false)} /> : null}
		</div>
	);
}
