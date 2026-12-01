// Public Firebase config (the web config and the bridge's database id), shared by the function (its /authorize
// page and Firestore handle), the Mac app and the emulator tests. A dependency-free leaf module: the daemon
// compiles it into its own build, so it must import nothing.
export const PROJECT_ID = 'imessage-fire-bridge';
export const WEB_CONFIG = {
  apiKey: 'AIzaSyDZ-Ocf3k-m3e309I8lYb1AOz6w1PV2IpQ',
  authDomain: 'imessage-fire-bridge.firebaseapp.com',
  projectId: PROJECT_ID,
  appId: '1:558887806601:web:2f49b1b432ea89495bc858',
  messagingSenderId: '558887806601',
};
// The database id must match firestore[0].database in firebase.json, which is the source the deploy reads.
export const BRIDGE_DATABASE_ID = 'bridge';
export const FIREBASE_CDN_VERSION = '13.4.0';
