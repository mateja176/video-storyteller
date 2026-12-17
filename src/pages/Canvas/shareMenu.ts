export type SocialShareMethod =
  | 'facebook'
  | 'twitter'
  | 'reddit'
  | 'whatsapp'
  | 'viber';

export interface ShareDestinationConfig {
  label: string;
  windowWidth: number;
  windowHeight: number;
  buildUrl: (storyUrl: string, userAgent?: string) => string;
}

const isMobileOrTablet = (userAgent: string): boolean =>
  /(android|iphone|ipad|mobile)/i.test(userAgent);

export const shareDestinations: Record<
  SocialShareMethod,
  ShareDestinationConfig
> = {
  facebook: {
    label: 'Share on Facebook',
    windowWidth: 550,
    windowHeight: 400,
    buildUrl: (storyUrl) =>
      `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(
        storyUrl,
      )}`,
  },
  twitter: {
    label: 'Share on Twitter',
    windowWidth: 550,
    windowHeight: 400,
    buildUrl: (storyUrl) =>
      `https://twitter.com/share?url=${encodeURIComponent(storyUrl)}`,
  },
  reddit: {
    label: 'Share on Reddit',
    windowWidth: 660,
    windowHeight: 460,
    buildUrl: (storyUrl) =>
      `https://www.reddit.com/submit?url=${encodeURIComponent(storyUrl)}`,
  },
  whatsapp: {
    label: 'Share on Whatsapp',
    windowWidth: 550,
    windowHeight: 400,
    buildUrl: (storyUrl, userAgent = navigator.userAgent) =>
      `https://${
        isMobileOrTablet(userAgent) ? 'api' : 'web'
      }.whatsapp.com/send?text=${encodeURIComponent(storyUrl)}`,
  },
  viber: {
    label: 'Share on Viber',
    windowWidth: 660,
    windowHeight: 460,
    buildUrl: (storyUrl) =>
      `viber://forward?text=${encodeURIComponent(storyUrl)}`,
  },
};

export const getShareDestinationUrl = (
  method: SocialShareMethod,
  storyUrl: string,
  userAgent?: string,
): string => shareDestinations[method].buildUrl(storyUrl, userAgent);

const getWindowCenterPosition = (width: number, height: number) => ({
  left:
    window.outerWidth / 2 +
    (window.screenX || window.screenLeft || 0) -
    width / 2,
  top:
    window.outerHeight / 2 +
    (window.screenY || window.screenTop || 0) -
    height / 2,
});

export const openShareDestination = (
  method: SocialShareMethod,
  storyUrl: string,
): Window | null => {
  const { windowWidth, windowHeight } = shareDestinations[method];
  const shareUrl = getShareDestinationUrl(method, storyUrl);
  const { left, top } = getWindowCenterPosition(windowWidth, windowHeight);

  const features = [
    `height=${windowHeight}`,
    `width=${windowWidth}`,
    `left=${left}`,
    `top=${top}`,
    'location=no',
    'toolbar=no',
    'status=no',
    'directories=no',
    'menubar=no',
    'scrollbars=yes',
    'resizable=no',
    'centerscreen=yes',
    'chrome=yes',
    'noopener',
    'noreferrer',
  ].join(', ');

  return window.open(shareUrl, '_blank', features);
};
