import React from 'react';
import { pdf } from '@react-pdf/renderer';
import { TaxWorksheetPDF } from '../components/TaxWorksheetPDF';
import type { TaxLedger } from '../engine/taxWorksheetLedger';

/** Renders the year-end tax worksheet ledger to a PDF file in memory. */
export const generateTaxWorksheetPdfBlob = async (ledger: TaxLedger): Promise<Blob> => {
  const doc = React.createElement(TaxWorksheetPDF, { ledger });
  return await pdf(doc as React.ReactElement).toBlob();
};
