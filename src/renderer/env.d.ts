/// <reference types="vite/client" />
import type { AppAPI } from '../shared/api';
import type { MobileHostAPI } from '../mobile/runtime';
declare global {
	interface Window {
		novel: AppAPI;
		novelPlatform?: 'desktop' | 'ios';
		novelMobile?: MobileHostAPI;
	}
}
