import { act, render } from '@testing-library/react';
import React from 'react';
import Progress, { ProgressProps } from './Progress';

const renderProgress = (props: ProgressProps) => {
  const result = render(<Progress {...props} />);

  const getTooltipTitle = () => {
    const tooltipTarget = result.container.querySelector('span');

    return tooltipTarget ? tooltipTarget.getAttribute('title') : null;
  };

  const getProgressWidth = () => {
    const bar = result.container.querySelector('span > div > div');

    return bar ? window.getComputedStyle(bar).width : '';
  };

  return {
    ...result,
    getTooltipTitle,
    getProgressWidth,
  };
};

describe('Progress', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('releases its interval on unmount without leaking timer ticks', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    const { unmount, getProgressWidth } = renderProgress({
      duration: 1000,
    });

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    const intervalHandle = setIntervalSpy.mock.results[0].value;

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(getProgressWidth()).toBe('20%');
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      unmount();
    });

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(intervalHandle);

    act(() => {
      jest.advanceTimersByTime(5000);
    });

    expect(jest.getTimerCount()).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('bounds rendered progress to 100% and releases its interval on completion', () => {
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    const { getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 1000,
    });

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('1.0s');
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    act(() => {
      jest.advanceTimersByTime(5000);
    });

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('1.0s');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('preserves pause and resume while releasing the interval when paused', () => {
    const { rerender, getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 1000,
      paused: false,
      stopped: false,
    });

    act(() => {
      jest.advanceTimersByTime(300);
    });

    expect(getProgressWidth()).toBe('30%');
    expect(getTooltipTitle()).toBe('0.3s');

    rerender(<Progress duration={1000} paused stopped={false} />);

    expect(jest.getTimerCount()).toBe(0);

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(getProgressWidth()).toBe('30%');
    expect(getTooltipTitle()).toBe('0.3s');

    rerender(<Progress duration={1000} paused={false} stopped={false} />);

    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(getProgressWidth()).toBe('50%');
    expect(getTooltipTitle()).toBe('0.5s');

    act(() => {
      jest.advanceTimersByTime(600);
    });

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('1.0s');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('resets progress to 0% and releases the interval when stopped', () => {
    const { rerender, getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 1000,
      paused: false,
      stopped: false,
    });

    act(() => {
      jest.advanceTimersByTime(400);
    });

    expect(getProgressWidth()).toBe('40%');
    expect(getTooltipTitle()).toBe('0.4s');

    rerender(<Progress duration={1000} paused stopped />);

    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
    expect(jest.getTimerCount()).toBe(0);

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');

    rerender(<Progress duration={1000} paused={false} stopped={false} />);

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(getProgressWidth()).toBe('20%');
    expect(getTooltipTitle()).toBe('0.2s');

    rerender(<Progress duration={1000} paused stopped={false} />);
    expect(getProgressWidth()).toBe('20%');
    expect(jest.getTimerCount()).toBe(0);

    rerender(<Progress duration={1000} paused stopped />);
    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('clamps fractional elapsed progress at 100% and releases the timer', () => {
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    const { getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 1000,
      elapsed: 995,
      paused: false,
      stopped: false,
    });

    expect(getProgressWidth()).toBe('99.5%');

    act(() => {
      jest.advanceTimersByTime(10);
    });

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('1.0s');
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('replaces the interval when duration changes and stops it if duration becomes invalid', () => {
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    const { rerender, getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 1000,
      paused: false,
      stopped: false,
    });

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(getProgressWidth()).toBe('20%');
    expect(jest.getTimerCount()).toBe(1);

    rerender(<Progress duration={2000} paused={false} stopped={false} />);

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(getProgressWidth()).toBe('30%');
    expect(getTooltipTitle()).toBe('0.6s');

    rerender(<Progress duration={0} paused={false} stopped={false} />);

    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
  });

  it('preserves externally supplied elapsed offsets including seek-before-play and clamping', () => {
    const { rerender, getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 10000,
      elapsed: -1,
      paused: true,
      stopped: true,
    });

    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
    expect(jest.getTimerCount()).toBe(0);

    rerender(
      <Progress duration={10000} elapsed={4000} paused stopped />,
    );

    expect(getProgressWidth()).toBe('40%');
    expect(getTooltipTitle()).toBe('4.0s');
    expect(jest.getTimerCount()).toBe(0);

    rerender(
      <Progress
        duration={10000}
        elapsed={4000}
        paused={false}
        stopped={false}
      />,
    );

    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(getProgressWidth()).toBe('50%');
    expect(getTooltipTitle()).toBe('5.0s');

    rerender(
      <Progress
        duration={10000}
        elapsed={15000}
        paused={false}
        stopped={false}
      />,
    );

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('10.0s');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('handles the initial -1 elapsed sentinel when playing without negative percentages', () => {
    const { getProgressWidth, getTooltipTitle } = renderProgress({
      duration: 10000,
      elapsed: -1,
      paused: false,
      stopped: false,
    });

    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(getProgressWidth()).toBe('10%');
    expect(getTooltipTitle()).toBe('1.0s');
  });

  it.each([0, -1, -1000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'does not render invalid percentages or start timers for duration %p',
    duration => {
      const { getProgressWidth, getTooltipTitle } = renderProgress({
        duration,
        elapsed: 500,
        paused: false,
        stopped: false,
      });

      expect(getProgressWidth()).toBe('0%');
      expect(getTooltipTitle()).toBe('0.0s');
      expect(jest.getTimerCount()).toBe(0);

      act(() => {
        jest.advanceTimersByTime(5000);
      });

      expect(getProgressWidth()).toBe('0%');
      expect(getTooltipTitle()).toBe('0.0s');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'sanitizes nonfinite elapsed offset %p without invalid percentages',
    elapsed => {
      const { getProgressWidth, getTooltipTitle } = renderProgress({
        duration: 10000,
        elapsed,
        paused: true,
        stopped: false,
      });

      expect(getProgressWidth()).toBe('0%');
      expect(getTooltipTitle()).toBe('0.0s');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('recovers cleanly when audio duration transitions from NaN to a finite value', () => {
    const { rerender, getProgressWidth, getTooltipTitle } = renderProgress({
      duration: Number.NaN,
      elapsed: 2000,
      paused: true,
      stopped: true,
    });

    expect(getProgressWidth()).toBe('0%');
    expect(getTooltipTitle()).toBe('0.0s');
    expect(jest.getTimerCount()).toBe(0);

    rerender(
      <Progress
        duration={10000}
        elapsed={2000}
        paused={false}
        stopped={false}
      />,
    );

    expect(getProgressWidth()).toBe('20%');
    expect(getTooltipTitle()).toBe('2.0s');
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(8000);
    });

    expect(getProgressWidth()).toBe('100%');
    expect(getTooltipTitle()).toBe('10.0s');
    expect(jest.getTimerCount()).toBe(0);
  });
});
