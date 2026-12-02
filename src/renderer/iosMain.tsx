import { createRoot } from 'react-dom/client';
import { createWebKitBridge, isWebKitBridgeAvailable } from '../mobile/bridgeTypes';
import { createDemoIosBridge } from '../mobile/mockBridge';
import { createMobileRuntime } from '../mobile/runtime';
import { MobileShell } from './shell/MobileShell';
import './style.css';

async function bootIos(): Promise<void> {
	window.novelPlatform = 'ios';
	document.documentElement.dataset.platform = 'ios';
	const bridge = isWebKitBridgeAvailable() ? createWebKitBridge() : createDemoIosBridge();
	const runtime = await createMobileRuntime(bridge);
	window.novel = runtime.api;
	window.novelMobile = runtime.mobile;
	createRoot(document.getElementById('root')!).render(<MobileShell />);
}

void bootIos();
