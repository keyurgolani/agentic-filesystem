-- GeoNames portability (wave 3): a republished data file (the city list is republished daily) that no longer matches its
-- pin waits for the admin to approve that exact file; the approved sha256 and size ride with the install request.
ALTER TABLE installs ADD COLUMN accept TEXT;              -- JSON {sha256, size, at}
