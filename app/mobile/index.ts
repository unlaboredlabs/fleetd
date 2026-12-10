// Side-effect import first so openPerf's `js` mark runs at bundle start even under Metro inlineRequires.
import './src/openPerf';
import { perfMark } from './src/openPerf';
import { registerRootComponent } from 'expo';

// First: Android starts the app headless for a notification and runs the task this defines (notifications.ts).
import { setUpNotifications } from './src/notifications';
// Before the first screen: the app's Light or Dark, where the person chose one in Settings.
import './src/appearance';
import App from './App';

setUpNotifications();
perfMark('start');
// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
