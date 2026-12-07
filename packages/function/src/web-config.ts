// Public Firebase config shared by the function, the Mac app and the emulator tests. A dependency-free leaf: the daemon
// compiles it into its own build, so it must import nothing. These are the emulator's demo values; real ones are never
// edited in (/authorize reads /__/firebase/init.json, and the Mac app build writes the deployed site's into its copy).
export const PROJECT_ID = 'demo-imessage-fire-bridge';
export const WEB_CONFIG = {
  apiKey: 'fake-api-key',
  authDomain: `${PROJECT_ID}.firebaseapp.com`,
  projectId: PROJECT_ID,
};
// The database id must match firestore[0].database in firebase.json, which is the source the deploy reads.
export const BRIDGE_DATABASE_ID = 'bridge';
export const FIREBASE_CDN_VERSION = '13.4.0';
