import { Box, Typography } from '@material-ui/core';
import { Button, Spinner } from 'components';
import React from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { authService } from 'services';

const AuthCallback: React.FC = () => {
  const history = useHistory();
  const location = useLocation();
  const [errorMessage, setErrorMessage] = React.useState('');

  React.useEffect(() => {
    const active = { current: true };
    authService
      .handleCallback(location.search)
      .then(({ returnTo }) => {
        if (active.current) {
          history.replace(returnTo || '/');
        }
      })
      .catch((error: Error) => {
        if (active.current) {
          setErrorMessage(error.message || 'Sign-in could not be completed.');
        }
      });

    return () => {
      // eslint-disable-next-line
      active.current = false;
    };
  }, [history, location.search]);

  if (errorMessage) {
    return (
      <Box
        display="flex"
        flexDirection="column"
        alignItems="center"
        justifyContent="center"
        p={4}
      >
        <Typography variant="h5" gutterBottom>
          Sign-in failed
        </Typography>
        <Typography color="error" role="alert" gutterBottom>
          {errorMessage}
        </Typography>
        <Button variant="contained" onClick={() => history.replace('/')}>
          Back to sign in
        </Button>
      </Box>
    );
  }

  return (
    <Box
      display="flex"
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      p={4}
    >
      <Spinner />
      <Typography variant="body1" style={{ marginTop: 16 }}>
        Signing in...
      </Typography>
    </Box>
  );
};

export default AuthCallback;
