import * as RTL from '@testing-library/react';
import React from 'react';
import ReactDOM from 'react-dom';
import App from '.';
import { isAnonymousAllowedPath } from './App';
import Provider from './Provider';

describe('App', () => {
  it('renders without crashing', () => {
    const div = document.createElement('div');
    ReactDOM.render(
      <Provider>
        <App />
      </Provider>,
      div,
    );
    ReactDOM.unmountComponentAtNode(div);
  });

  test('Search', () => {
    const { getByText } = RTL.render(<App />);
    expect(getByText('Sign in')).toBeInTheDocument();
  });

  it('allows anonymous access only for /canvas/:storyId and /auth/callback', () => {
    expect(isAnonymousAllowedPath('/canvas/story-123_abc')).toBe(true);
    expect(isAnonymousAllowedPath('/auth/callback')).toBe(true);
    expect(isAnonymousAllowedPath('/')).toBe(false);
    expect(isAnonymousAllowedPath('/canvas')).toBe(false);
    expect(isAnonymousAllowedPath('/profile')).toBe(false);
    expect(isAnonymousAllowedPath('/images')).toBe(false);
  });
});
