/**
 * What the app knows about the Redstring account on this device.
 *
 * status: 'disabled' (no accounts server in this build) | 'idle' (not read
 * yet) | 'signed-out' | 'loading' | 'signed-in'. `me` is the server's
 * /v1/me answer while signed in. `notice` is one line for the Account page
 * about the last thing that happened ({ type: 'info'|'error', text }).
 */
import { create } from 'zustand';

const useAccountStore = create(() => ({
  status: 'idle',
  me: null,
  config: null,
  notice: null,
  busy: null,
}));

export default useAccountStore;
