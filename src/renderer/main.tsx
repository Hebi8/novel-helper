import { createRoot } from 'react-dom/client';
import { createWebKitBridge, isWebKitBridgeAvailable } from '../mobile/bridgeTypes';
import { createDemoIosBridge } from '../mobile/mockBridge';
import { createMobileRuntime } from '../mobile/runtime';
import { App } from './App';
import { SettingsWindow } from './settings/SettingsWindow';
import { MobileShell } from './shell/MobileShell';
import { TabBar } from './shell/TabBar';
import './style.css';

const params = new URLSearchParams(location.search);
const isMobile = window.novelPlatform === 'ios' || params.has('mobile') || isWebKitBridgeAvailable();

if (isMobile) {
	window.novelPlatform = 'ios';
	document.documentElement.dataset.platform = 'ios';
	const bridge = isWebKitBridgeAvailable() ? createWebKitBridge() : createDemoIosBridge();
	void createMobileRuntime(bridge).then((runtime) => {
		window.novel = runtime.api;
		window.novelMobile = runtime.mobile;
		createRoot(document.getElementById('root')!).render(<MobileShell />);
	});
} else {
	if (params.has('tabbar')) {
		document.documentElement.dataset.tabbar = 'true';
	}
	createRoot(document.getElementById('root')!).render(
		params.has('settings') ? <SettingsWindow /> : params.has('tabbar') ? <TabBar /> : <App />,
	);
}
