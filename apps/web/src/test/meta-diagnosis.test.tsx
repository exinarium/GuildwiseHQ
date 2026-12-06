import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MetaDiagnosis } from '../components/video/MetaDiagnosis.tsx';

describe('MetaDiagnosis', () => {
  it('shows what Meta answered: type, container status and the body', () => {
    render(
      <MetaDiagnosis
        network="instagram"
        diagnosis={{
          stage: 'upload',
          httpStatus: 400,
          errorType: 'ProcessingFailedError',
          message: 'Request processing failed',
          container: { id: 'c1', statusCode: 'ERROR', status: 'Error: 2207026' },
          body: '{"debug_info":{"retriable":false}}',
        }}
      />,
    );
    const box = screen.getByTestId('meta-diagnosis');
    expect(within(box).getByText('ProcessingFailedError')).toBeTruthy();
    expect(within(box).getByText('400')).toBeTruthy();
    expect(within(box).getByText('ERROR')).toBeTruthy();
    expect(within(box).getByText('Error: 2207026')).toBeTruthy();
    expect(box.textContent).toContain('"retriable":false');
  });
});
