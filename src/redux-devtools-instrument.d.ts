declare module 'redux-devtools-instrument' {
  export default function instrument(
    monitorReducer: undefined,
    options: { maxAge: number },
  ): import('redux').StoreEnhancer;

  export const ActionCreators: import('pages/Canvas/utils').IActionCreators;
}
