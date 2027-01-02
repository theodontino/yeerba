// The browser uses authenticated image/audio URLs. Do not expose storage paths.
export function withoutMediaPaths<T extends {relativeLocator?:unknown;avatarRelativeLocator?:unknown}>(record:T){
  const copy={...record};
  delete copy.relativeLocator;
  delete copy.avatarRelativeLocator;
  return copy as Omit<T,"relativeLocator"|"avatarRelativeLocator">;
}
