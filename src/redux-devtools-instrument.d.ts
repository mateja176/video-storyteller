declare module 'redux-devtools-instrument' {
  export default function instrument(
    monitorReducer: undefined,
    options: { maxAge: number },
  ): import('redux').StoreEnhancer<{
    liftedStore: import('redux').Store<
      Omit<import('pages/Canvas/utils').MonitorProps, 'dispatch'>
    >;
  }>;

  export const ActionCreators: import('pages/Canvas/utils').IActionCreators;
}
