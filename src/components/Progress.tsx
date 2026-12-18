import { Box, useTheme } from '@material-ui/core';
import { Tooltip } from 'components';
import React from 'react';

export const progressHeight = 5;

export interface ProgressProps {
  duration: number;
  elapsed?: number;
  paused?: boolean;
  stopped?: boolean;
}

const isValidDuration = (duration: number): boolean =>
  Number.isFinite(duration) && duration / 100 > 0;

const clampPercentage = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(100, Math.max(0, value));
};

const getElapsedPercentage = (duration: number, elapsed: number): number => {
  if (!isValidDuration(duration) || !Number.isFinite(elapsed) || elapsed <= 0) {
    return 0;
  }

  return clampPercentage((elapsed / duration) * 100);
};

const Progress: React.FC<ProgressProps> = ({
  duration,
  elapsed = 0,
  paused = false,
  stopped = false,
}) => {
  const theme = useTheme();
  const hasValidDuration = isValidDuration(duration);
  const elapsedPercentage = getElapsedPercentage(duration, elapsed);

  const [percentage, setPercentage] = React.useState(
    stopped ? 0 : elapsedPercentage,
  );

  React.useEffect(() => {
    setPercentage(elapsedPercentage);
  }, [elapsedPercentage]);

  React.useEffect(() => {
    if (!hasValidDuration) {
      setPercentage(0);
    }
  }, [hasValidDuration]);

  React.useEffect(() => {
    if (stopped) {
      setPercentage(0);
    }
  }, [stopped]);

  const displayedPercentage = hasValidDuration
    ? clampPercentage(percentage)
    : 0;
  const isComplete = displayedPercentage >= 100;

  React.useEffect(() => {
    if (!hasValidDuration || paused || stopped || isComplete) {
      return undefined;
    }

    const durationPerOnePercentage = duration / 100;
    const interval = setInterval(() => {
      setPercentage(currentPercentage =>
        clampPercentage(currentPercentage + 1),
      );
    }, durationPerOnePercentage);

    return () => {
      clearInterval(interval);
    };
  }, [duration, hasValidDuration, paused, stopped, isComplete]);

  const displayedSeconds = hasValidDuration
    ? (displayedPercentage * duration) / 100 / 1000
    : 0;

  return (
    <Tooltip title={`${displayedSeconds.toFixed(1)}s`} placement="top-start">
      <Box
        height={progressHeight}
        bgcolor={theme.palette.primary.light}
        style={{
          position: 'relative',
        }}
      >
        <Box
          height="100%"
          bgcolor={theme.palette.primary.dark}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: `${displayedPercentage}%`,
          }}
        />
      </Box>
    </Tooltip>
  );
};

export default Progress;
