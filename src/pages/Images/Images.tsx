/* eslint-disable camelcase */
/* eslint-disable react/jsx-curly-newline */

import {
  Box,
  CircularProgress,
  ExpansionPanel,
  ExpansionPanelDetails,
  ExpansionPanelSummary,
  TextField,
} from '@material-ui/core';
import { ExpandMore } from '@material-ui/icons';
import { Button, Link, Loader } from 'components';
import { LibraryImage } from 'models';
import { range } from 'ramda';
import React from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { AutoSizer, IndexRange, List } from 'react-virtualized';
import {
  createFetchFiles,
  createSetImageLibraryQuery,
  fetchLibraryImagesThunk,
  libraryImagePageSize,
  selectAreLibraryImagesLoading,
  selectImageLibrary,
  selectStorageFilesLoading,
  selectStorageImages,
} from 'store';
import { storageImageWidth, storageImageWidthMinusScroll } from 'styles';
import urlJoin from 'url-join';
import {
  absoluteRootPaths,
  isLibraryImagesRequestParams,
  secondaryPaths,
  useActions,
} from 'utils';
import { Empty } from './Empty';
import ImageBlock from './ImageBlock';
import { ImageRow } from './ImageRow';

const spacing = 10;

const expansionPanelHeight = 64;

export interface ImagesProps
  extends Pick<
    React.HTMLProps<HTMLDivElement>,
    'onMouseEnter' | 'onMouseLeave'
  > {
  heightExpression?: string;
}

const Images: React.FC<ImagesProps> = ({
  onMouseEnter,
  onMouseLeave,
  heightExpression,
}) => {
  const { fetchFiles } = useActions({
    fetchFiles: createFetchFiles.request,
  });

  const storageFilesLoading = useSelector(selectStorageFilesLoading);
  const uploadedImages = useSelector(selectStorageImages);

  React.useEffect(() => {
    fetchFiles({ path: 'images' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dispatch = useDispatch();
  const { fetchLibraryImages } = useActions({
    fetchLibraryImages: fetchLibraryImagesThunk,
  });
  const { query: searchQuery, images: libraryImages, total } = useSelector(
    selectImageLibrary,
  );
  const loading = useSelector(selectAreLibraryImagesLoading);

  const [query, setQuery] = React.useState('');
  const searchTimer = React.useRef<number>();
  const normalizedQuery = query.trim();

  React.useEffect(
    () => () => {
      window.clearTimeout(searchTimer.current);
      dispatch(createSetImageLibraryQuery(''));
    },
    [dispatch],
  );

  const loadVisiblePages = ({ startIndex, stopIndex }: IndexRange) => {
    const firstPage = Math.floor(startIndex / libraryImagePageSize);
    const lastRow = Math.min(total - 1, stopIndex + 10);
    const lastPage = Math.floor(lastRow / libraryImagePageSize);
    range(firstPage, lastPage + 1).forEach((page) => {
      fetchLibraryImages(searchQuery, page * libraryImagePageSize);
    });
  };

  return (
    <Box
      display="flex"
      flexDirection="column"
      height="100%"
      width={storageImageWidth}
      style={{ position: 'absolute' }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {!storageFilesLoading && uploadedImages.length === 0 && (
        <Box display="flex" justifyContent="center" my={2}>
          <Link
            to={urlJoin(absoluteRootPaths.images, secondaryPaths.upload)}
            style={{ fontStyle: 'italic' }}
          >
            Upload your first images
          </Link>
        </Box>
      )}
      {(storageFilesLoading || uploadedImages.length) && (
        <Loader isLoading={storageFilesLoading}>
          <ExpansionPanel>
            <ExpansionPanelSummary expandIcon={<ExpandMore />}>
              Uploaded images
            </ExpansionPanelSummary>
            <ExpansionPanelDetails
              style={{
                padding: 0,
                display: 'block',
                height: `calc((${heightExpression}) - ${expansionPanelHeight}px)`,
                overflow: 'auto',
              }}
            >
              {uploadedImages.map(({ name, customMetadata, downloadUrl }) => (
                <ImageBlock
                  key={name}
                  mb={spacing}
                  downloadUrl={downloadUrl}
                  name={customMetadata.name}
                  height={customMetadata.height}
                  width={customMetadata.width}
                  thumbnailWidth={storageImageWidthMinusScroll}
                />
              ))}
            </ExpansionPanelDetails>
          </ExpansionPanel>
        </Loader>
      )}
      <TextField
        id="image-library-search"
        value={query}
        onChange={({ target: { value } }) => {
          setQuery(value);
          const nextQuery = value.trim();
          if (nextQuery === normalizedQuery) {
            return;
          }

          window.clearTimeout(searchTimer.current);
          dispatch(createSetImageLibraryQuery(''));
          if (nextQuery) {
            searchTimer.current = window.setTimeout(() => {
              dispatch(createSetImageLibraryQuery(nextQuery));
            }, 500);
          }
        }}
        label="Search available images"
        variant="outlined"
        InputProps={{
          endAdornment: loading ? (
            <CircularProgress color="inherit" size={20} />
          ) : null,
        }}
        style={{
          width: `calc(100% - ${spacing * 2}px)`,
          margin: spacing,
          marginTop: spacing * 2,
        }}
      />
      <Box flex={1}>
        {searchQuery && searchQuery === normalizedQuery && (
          <AutoSizer>
            {({ height, width }) => (
              <List
                onRowsRendered={loadVisiblePages}
                height={height}
                width={width}
                rowRenderer={({ key, index, style }) => {
                  const libraryImage: LibraryImage | undefined =
                    libraryImages[index];

                  return (
                    <Box key={key} style={style}>
                      {!libraryImage ? null : libraryImage === 'loading' ? (
                        <Box
                          bgcolor="#eee"
                          height={storageImageWidthMinusScroll}
                        />
                      ) : isLibraryImagesRequestParams(libraryImage) ? (
                        <Box>
                          Failed to fetch.{' '}
                          <Button
                            onClick={() => {
                              fetchLibraryImages(
                                searchQuery,
                                libraryImage.startIndex,
                                true,
                              );
                            }}
                          >
                            Retry
                          </Button>
                        </Box>
                      ) : (
                        <ImageRow {...libraryImage} />
                      )}
                    </Box>
                  );
                }}
                rowHeight={storageImageWidth}
                rowCount={total}
                noRowsRenderer={Empty}
              />
            )}
          </AutoSizer>
        )}
      </Box>
    </Box>
  );
};

export default Images;
